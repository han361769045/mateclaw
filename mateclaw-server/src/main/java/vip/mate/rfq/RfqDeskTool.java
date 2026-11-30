package vip.mate.rfq;

import lombok.RequiredArgsConstructor;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;
import vip.mate.agent.context.ChatOrigin;
import vip.mate.exception.MateClawException;

import java.util.List;

@Component
@RequiredArgsConstructor
public class RfqDeskTool {
    private final RfqService service;

    public record Summary(String id, String inquiryNumber, String round, String customer,
                          String title, String deadline, RfqModels.Status status) {}

    @Tool(name = "rfq_my_cases", description = "List GSCM inquiry cases assigned to the signed-in salesperson or buyer.")
    public List<Summary> myCases(ToolContext context) {
        ChatOrigin origin = member(context);
        return service.cases(origin.workspaceId(), origin.requesterUserId()).stream()
                .map(c -> new Summary(c.id(), c.inquiryNumber(), c.round(), c.customer(),
                        c.title(), c.deadline(), c.status())).toList();
    }

    @Tool(name = "rfq_case", description = "Read an assigned inquiry, its material lines, quote versions and workflow status.")
    public RfqModels.CaseView getCase(@ToolParam(description = "Internal case id from rfq_my_cases") String caseId,
                                     ToolContext context) {
        ChatOrigin origin = member(context);
        return service.get(origin.workspaceId(), origin.requesterUserId(), caseId);
    }

    @Tool(name = "rfq_supplier_candidates", description = "Read comparable supplier quotes on assigned inquiry lines. Check recency, units and currency before reuse.")
    public List<RfqModels.SupplierCandidate> candidates(@ToolParam(description = "Internal case id from rfq_my_cases") String caseId,
                                                        ToolContext context) {
        ChatOrigin origin = member(context);
        return service.candidates(origin.workspaceId(), origin.requesterUserId(), caseId);
    }

    private static ChatOrigin member(ToolContext context) {
        var origin = ChatOrigin.from(context);
        if (origin.cronOrigin() || !"web".equals(origin.channelType()) || origin.workspaceId() == null
                || origin.requesterUserId() == null) {
            throw new MateClawException(403, "请使用自己的 MateClaw Web 账号打开询价工作台。");
        }
        return origin;
    }
}
