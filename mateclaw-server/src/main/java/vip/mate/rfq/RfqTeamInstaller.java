package vip.mate.rfq;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;
import vip.mate.agent.binding.service.AgentBindingService;
import vip.mate.agent.model.AgentEntity;
import vip.mate.agent.service.TemplateService;
import vip.mate.skill.model.SkillEntity;
import vip.mate.skill.service.SkillService;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.Set;

@Slf4j
@Component
public class RfqTeamInstaller {
    static final String SKILL = "gscm-rfq-flow";
    private final long workspace;
    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final SkillService skills;
    private final TemplateService templates;
    private final AgentBindingService bindings;

    public RfqTeamInstaller(@Value("${GSCM_WORKFLOW_WORKSPACE_ID:0}") long workspace, JdbcTemplate db,
                            TransactionTemplate tx, SkillService skills, TemplateService templates,
                            AgentBindingService bindings) {
        this.workspace = workspace;
        this.db = db;
        this.tx = tx;
        this.skills = skills;
        this.templates = templates;
        this.bindings = bindings;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void installConfiguredTeam() {
        if (workspace <= 0) return;
        try {
            tx.executeWithoutResult(ignored -> install());
        } catch (RuntimeException ex) {
            log.error("GSCM team setup for workspace {} failed. Inspect skill and employee setup before enabling intake.", workspace, ex);
        }
    }

    private void install() {
        Long owner = db.queryForObject("SELECT owner_id FROM mate_workspace WHERE id=? AND deleted=0 FOR UPDATE",
                Long.class, workspace);
        SkillEntity skill = skills.findByName(SKILL, workspace);
        if (skill == null) {
            skill = new SkillEntity();
            skill.setName(SKILL);
            skill.setWorkspaceId(workspace);
            skill.setNameZh("GSCM 询报价协作");
            skill.setNameEn("GSCM inquiry workflow");
            skill.setDescription("跟进个人询报价待办、物料、供应商和销售回价。");
            skill.setVersion("1.0.0");
            skill.setAuthor("MateClaw GSCM");
            try {
                skill.setSkillContent(new ClassPathResource("rfq/" + SKILL + "/SKILL.md").getContentAsString(StandardCharsets.UTF_8));
            } catch (IOException ex) {
                throw new UncheckedIOException(ex);
            }
            skill = skills.createSkill(skill);
        }
        if (!Long.valueOf(workspace).equals(skill.getWorkspaceId())) {
            throw new IllegalStateException("Conflicting skill name in another workspace");
        }
        for (String role : new String[]{"sales", "buyer"}) {
            String tags = "gscm,rfq," + role;
            Integer existing = db.queryForObject("SELECT COUNT(*) FROM mate_agent WHERE workspace_id=? AND tags=? AND deleted=0",
                    Integer.class, workspace, tags);
            if (existing != null && existing > 0) continue;
            AgentEntity employee = templates.applyTemplate("gscm-rfq-" + role, workspace, owner, "zh-CN");
            if (!Set.of(skill.getId()).equals(bindings.getBoundSkillIds(employee.getId())) ||
                    !Set.of("RfqDeskTool").equals(bindings.getBoundToolNames(employee.getId()))) {
                throw new IllegalStateException("Incomplete skill or tool bindings for GSCM " + role);
            }
        }
        log.info("GSCM sales and purchasing assistants configured for workspace {}", workspace);
    }
}
