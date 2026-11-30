package vip.mate.rfq;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import vip.mate.exception.MateClawException;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static vip.mate.rfq.RfqModels.*;
import static vip.mate.rfq.RfqValidation.*;

@Service
@Transactional
public class RfqService {
    private static final TypeReference<List<Quote>> QUOTES = new TypeReference<>() {};
    private static final TypeReference<List<Route>> ROUTES = new TypeReference<>() {};
    private static final Preference DISABLED = new Preference(false, "", "", null);
    private static final String VISIBLE = " workspace_id=? AND (sales_id=? OR (buyer_id=? AND status<>'SALES_NEW')) ";
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final RfqQuoteHistory history;

    private final boolean mailEnabled;

    public RfqService(JdbcTemplate db, ObjectMapper json, RfqQuoteHistory history,
                      @Value("${GSCM_WORKFLOW_MAIL_ENABLED:false}") boolean mailEnabled) {
        this.mailEnabled = mailEnabled;
        this.db = db;
        this.json = json;
        this.history = history;
    }

    /** Use the same immutable account id for membership and row visibility, including tool calls. */
    private void requireMember(long workspace, long user, boolean canWrite) {
        String roles = canWrite ? " AND m.role IN ('member','admin','owner')" : "";
        List<Integer> members = db.queryForList("""
                SELECT 1 FROM mate_workspace_member m
                JOIN mate_user u ON u.id=m.user_id AND u.enabled=TRUE AND u.deleted=0
                JOIN mate_workspace w ON w.id=m.workspace_id AND w.deleted=0
                WHERE m.workspace_id=? AND m.user_id=? AND m.deleted=0
                """ + roles, Integer.class, workspace, user);
        if (members.isEmpty()) throw new MateClawException(403, "需要有效的工作区成员权限");
    }

    private void requireRoutingAdmin(long workspace, long user) {
        requireMember(workspace, user, true);
        Integer count = db.queryForObject("""
                SELECT COUNT(*) FROM mate_workspace_member
                WHERE workspace_id=? AND user_id=? AND deleted=0 AND role IN ('admin','owner')
                """, Integer.class, workspace, user);
        if (count == null || count == 0) throw new MateClawException(403, "仅工作区管理员可以管理询价归属");
    }

    public Routing routes(long workspace, long actor) {
        requireRoutingAdmin(workspace, actor);
        return readRouting(workspace);
    }

    // Called only by the adapter controller with its configured workspace, never an ID supplied by the adapter.
    Routing readRouting(long workspace) {
        return db.query("SELECT version,rules_json FROM mate_rfq_routing WHERE workspace_id=?", (rs, idx) -> {
            try {
                return new Routing(rs.getInt("version"),json.readValue(rs.getString("rules_json"), ROUTES));
            } catch (JsonProcessingException e) {
                throw new SQLException("Invalid stored inquiry routing configuration", e);
            }
        }, workspace).stream().findFirst().orElse(new Routing(0,List.of()));
    }

    public Routing saveRoutes(long workspace, long actor, Routing request) {
        // Take the lock before any snapshot read (MySQL REPEATABLE READ).
        lockWorkspace(workspace);
        requireRoutingAdmin(workspace, actor);
        if (request == null || request.version() == null || request.rules() == null || request.rules().size() > 5000) {
            throw bad("请输入有效的归属配置（最多 5000 项）");
        }
        int version = readRouting(workspace).version();
        if (request.version() != version) throw new MateClawException(409, "归属配置已更新，请刷新重试");
        var rules = new java.util.ArrayList<Route>();
        var keys = new java.util.HashSet<List<String>>();
        var members = new java.util.HashSet<Long>();
        for (Route rule : request.rules()) {
            if (rule == null || !("INQUIRY".equals(rule.kind()) || "CUSTOMER".equals(rule.kind()))) {
                throw bad("归属类型必须是客户或询价单号");
            }
            String value = text(rule.value(), "INQUIRY".equals(rule.kind()) ? 128 : 240, true);
            if (!keys.add(List.of(rule.kind(),value))) throw bad("同一客户或询价单号只能分配一次");
            long seller = id(rule.salesUserId());
            members.add(seller);
            String buyerId = rule.buyerUserId();
            Long buyer = buyerId == null || buyerId.isBlank() ? null : id(buyerId);
            if (buyer != null) {
                if (buyer == seller) throw bad("请选择与销售不同的采购经办人");
                members.add(buyer);
            }
            rules.add(new Route(rule.kind(),value,Long.toString(seller),buyer == null ? null : buyer.toString()));
        }
        members.forEach(member -> requireMember(workspace,member,true));
        String encoded = encode(rules);
        if (version == 0) {
            db.update("INSERT INTO mate_rfq_routing(workspace_id,version,rules_json) VALUES(?,1,?)", workspace, encoded);
        } else {
            db.update("UPDATE mate_rfq_routing SET version=?,rules_json=? WHERE workspace_id=?", version+1, encoded, workspace);
        }
        return new Routing(version+1,List.copyOf(rules));
    }

    private static Route resolveRoute(List<Route> rules, Inquiry inquiry) {
        Route customer = null;
        for (Route rule : rules) {
            if ("INQUIRY".equals(rule.kind()) && rule.value().equals(inquiry.inquiryNumber())) return rule;
            if ("CUSTOMER".equals(rule.kind()) && rule.value().equals(inquiry.customer())) customer = rule;
        }
        return customer;
    }

    private void requireBuyer(long workspace, long seller, long buyer) {
        if (buyer == seller) throw bad("请选择另一位工作区成员作为采购经办人");
        requireMember(workspace, buyer, true);
    }

    private void lockWorkspace(long workspace) {
        if (db.queryForList("SELECT id FROM mate_workspace WHERE id=? AND deleted=0 FOR UPDATE", Long.class,
                workspace).isEmpty()) throw new MateClawException(404, "工作区不存在");
    }

    private Preference readPreference(long workspace, long user) {
        return db.query("SELECT * FROM mate_rfq_preference WHERE workspace_id=? AND sales_id=?", (rs, i) ->
                new Preference(rs.getBoolean("enabled"), rs.getString("customer_filter"), rs.getString("keyword_filter"),
                        rs.getString("buyer_id")), workspace, user).stream().findFirst().orElse(DISABLED);
    }

    public Preference preference(long workspace, long user) {
        requireMember(workspace, user, false);
        return readPreference(workspace, user);
    }

    public Preference savePreference(long workspace, long user, Preference input) {
        lockWorkspace(workspace);
        requireMember(workspace, user, true);
        if (input == null) throw bad("缺少关注设置");
        Long buyer = input.buyerUserId() == null || input.buyerUserId().isBlank() ? null : id(input.buyerUserId());
        if (buyer != null) requireBuyer(workspace, user, buyer);
        Preference value = new Preference(input.enabled(), text(input.customer(), 240, false),
                text(input.keyword(), 240, false), buyer == null ? null : buyer.toString());
        int changed = db.update("""
                UPDATE mate_rfq_preference SET enabled=?,customer_filter=?,keyword_filter=?,buyer_id=?
                WHERE workspace_id=? AND sales_id=?
                """, value.enabled(), value.customer(), value.keyword(), buyer, workspace, user);
        if (changed == 0 && db.queryForObject("SELECT COUNT(*) FROM mate_rfq_preference WHERE workspace_id=? AND sales_id=?",
                Integer.class, workspace, user) == 0) {
            db.update("INSERT INTO mate_rfq_preference(workspace_id,sales_id,enabled,customer_filter,keyword_filter,buyer_id) VALUES(?,?,?,?,?,?)",
                    workspace, user, value.enabled(), value.customer(), value.keyword(), buyer);
        }
        return value;
    }

    /** The workspace belongs to the configured adapter key; a client cannot select it in the payload. */
    public Ingested ingest(long workspace, Inquiry raw) {
        Inquiry data = normalize(raw);
        long seller = id(data.salesUserId());
        lockWorkspace(workspace);
        Route route = resolveRoute(readRouting(workspace).rules(), data);
        if (route == null) return new Ingested(false, null);
        if (!route.salesUserId().equals(data.salesUserId())) {
            throw new MateClawException(409, "工作站读取期间询价归属已变更，请重新查询");
        }
        requireMember(workspace, seller, true);
        var existing = db.query("SELECT id,sales_id FROM mate_rfq_case WHERE workspace_id=? AND inquiry_number=? AND inquiry_round=?",
                (rs, i) -> rs.getLong("sales_id") == seller ? new Ingested(true, rs.getString("id")) : new Ingested(false, null),
                workspace, data.inquiryNumber(), data.round());
        if (!existing.isEmpty()) return existing.getFirst();
        Preference pref = readPreference(workspace, seller);
        if (!matches(pref, data)) return new Ingested(false, null);
        String buyerId = route.buyerUserId() == null ? pref.buyerUserId() : route.buyerUserId();
        Long buyer = buyerId == null ? null : id(buyerId);
        if (buyer != null) requireBuyer(workspace, seller, buyer);
        String caseId = UUID.randomUUID().toString();
        db.update("""
                INSERT INTO mate_rfq_case(id,workspace_id,inquiry_number,inquiry_round,inquiry_json,sales_id,buyer_id,
                status,version,procurement_json,quote_json,portal_receipt,updated_at)
                VALUES(?,?,?,?,?,?,?,'SALES_NEW',1,'[]','[]','',?)
                """, caseId, workspace, data.inquiryNumber(), data.round(), encode(data), seller, buyer, now());
        notify(workspace, seller, caseId, "有新的客户询价单 " + data.inquiryNumber());
        return new Ingested(true, caseId);
    }

    public List<CaseView> cases(long workspace, long user) {
        requireMember(workspace, user, false);
        return db.query("SELECT * FROM mate_rfq_case WHERE" + VISIBLE + "ORDER BY updated_at DESC, id",
                (rs, i) -> readCase(rs), workspace, user, user);
    }

    public CaseView get(long workspace, long user, String caseId) {
        requireMember(workspace, user, false);
        return visible(workspace, user, caseId);
    }

    private CaseView visible(long workspace, long user, String caseId) {
        return db.query("SELECT * FROM mate_rfq_case WHERE" + VISIBLE + "AND id=?", (rs, i) -> readCase(rs),
                workspace, user, user, caseId).stream().findFirst().orElseThrow(() -> new MateClawException(404, "询价单不存在"));
    }

    public List<SupplierCandidate> candidates(long workspace, long user, String caseId) {
        return history.candidates(workspace, user, get(workspace, user, caseId));
    }

    public CaseView act(long workspace, long user, String caseId, String action, Action request) {
        requireMember(workspace, user, true);
        CaseView entry = visible(workspace, user, caseId);
        if (request == null || request.version() == null) throw bad("缺少报价版本");
        if (request.version() != entry.version()) throw conflict();
        boolean procurementAction = "return-quote".equals(action);
        String owner = procurementAction ? entry.buyerUserId() : entry.salesUserId();
        if (owner == null || user != id(owner)) throw new MateClawException(403, "此操作仅限本单指定经办人");
        var nextQuotes = entry.quotes();
        var procurement = entry.procurementQuotes();
        String receipt = entry.portalReceipt();
        Long buyer = entry.buyerUserId() == null ? null : id(entry.buyerUserId());
        long recipient;
        Status next;
        String notice;
        switch (action) {
            case "handoff" -> {
                requireState(entry, Status.SALES_NEW);
                if (request.buyerUserId() != null) buyer = id(request.buyerUserId());
                if (buyer == null) throw bad("请指定接收本单的采购经办人");
                requireBuyer(workspace, user, buyer);
                next = Status.BUYER_SOURCING;
                recipient = buyer;
                notice = "请进行供应商询价";
            }
            case "return-quote" -> {
                requireState(entry, Status.BUYER_SOURCING);
                procurement = quotes(entry.lines(), request.quotes());
                nextQuotes = procurement;
                next = Status.SALES_REVIEW;
                recipient = id(entry.salesUserId());
                notice = "采购已回价，请审核销售报价";
            }
            case "save-draft" -> {
                if (entry.status() != Status.DRAFT_CONFIRMED) requireState(entry, Status.SALES_REVIEW);
                nextQuotes = quotes(entry.lines(), request.quotes());
                next = Status.SALES_REVIEW;
                recipient = 0;
                notice = "";
            }
            case "confirm-draft" -> {
                requireState(entry, Status.SALES_REVIEW);
                if (request.quotes() != null) throw bad("请先保存修改的报价，再确认版本");
                next = Status.DRAFT_CONFIRMED;
                recipient = 0;
                notice = "";
            }
            case "authorize-submit" -> {
                requireState(entry, Status.DRAFT_CONFIRMED);
                if (request.quotes() != null || !entry.inquiryNumber().equals(request.confirmation())) {
                    throw bad("最终确认需要核对并输入当前询价单号");
                }
                next = Status.SUBMIT_AUTHORIZED;
                recipient = 0;
                notice = "";
            }
            case "record-submitted" -> {
                requireState(entry, Status.SUBMIT_AUTHORIZED);
                receipt = text(request.portalReceipt(), 512, true);
                next = Status.SUBMITTED;
                recipient = buyer;
                notice = "销售已登记门户提交回执";
            }
            default -> throw bad("未知的工作流操作");
        }
        int count = db.update("""
                UPDATE mate_rfq_case SET status=?,buyer_id=?,version=version+1,procurement_json=?,quote_json=?,
                portal_receipt=?,updated_at=? WHERE id=? AND workspace_id=? AND status=? AND version=?
                """, next.name(), buyer, encode(procurement), encode(nextQuotes), receipt, now(), caseId,
                workspace, entry.status().name(), entry.version());
        if (count != 1) throw conflict();
        if (procurementAction) history.record(workspace, entry, procurement);
        if (recipient != 0) notify(workspace, recipient, caseId, notice + " · " + entry.inquiryNumber());
        return visible(workspace, user, caseId);
    }

    public List<Notice> notifications(long workspace, long user, String after) {
        requireMember(workspace, user, false);
        String sql = "SELECT * FROM mate_rfq_notice WHERE workspace_id=? AND recipient_id=?";
        var args = new java.util.ArrayList<Object>(List.of(workspace, user));
        if (after == null) sql += " ORDER BY id DESC";
        else {
            sql += " AND id>? ORDER BY id";
            args.add("0".equals(after) ? 0L : id(after));
        }
        return db.query(sql + " LIMIT 50", (rs, i) -> new Notice(rs.getString("id"), rs.getString("case_id"),
                rs.getString("message"), rs.getTimestamp("created_at").toInstant().toString(), rs.getBoolean("is_read")),
                args.toArray());
    }

    public void readNotice(long workspace, long user, String noticeId) {
        requireMember(workspace, user, false);
        db.update("UPDATE mate_rfq_notice SET is_read=TRUE WHERE workspace_id=? AND recipient_id=? AND id=?",
                workspace, user, id(noticeId));
    }

    private void notify(long workspace, long recipient, String caseId, String message) {
        // Serialize insert/commit order per recipient so incremental readers cannot skip a late commit.
        db.queryForObject("SELECT id FROM mate_user WHERE id=? FOR UPDATE", Long.class, recipient);
        Timestamp timestamp = now();
        db.update("""
                INSERT INTO mate_rfq_notice(workspace_id,recipient_id,case_id,message,created_at,is_read,mail_state,mail_after)
                VALUES(?,?,?,?,?,FALSE,?,?)
                """, workspace, recipient, caseId, message, timestamp, mailEnabled ? "PENDING" : "OFF", timestamp);
    }

    private CaseView readCase(ResultSet rs) throws SQLException {
        try {
            Inquiry data = json.readValue(rs.getString("inquiry_json"), Inquiry.class);
            return new CaseView(rs.getString("id"), data.inquiryNumber(), data.customer(), data.title(), data.round(),
                    data.publishedAt(), data.deadline(), data.currency(), data.taxIncluded(), data.taxRate(), data.lines(), rs.getString("sales_id"),
                    rs.getString("buyer_id"), Status.valueOf(rs.getString("status")), rs.getInt("version"),
                    json.readValue(rs.getString("procurement_json"), QUOTES), json.readValue(rs.getString("quote_json"), QUOTES),
                    rs.getTimestamp("updated_at").toInstant().toString(), rs.getString("portal_receipt"));
        } catch (JsonProcessingException e) {
            throw new SQLException("Invalid stored RFQ payload", e);
        }
    }

    private String encode(Object value) {
        try { return json.writeValueAsString(value); }
        catch (JsonProcessingException e) { throw new IllegalStateException("Could not serialize RFQ data", e); }
    }

    private static void requireState(CaseView item, Status expected) {
        if (item.status() != expected) throw conflict();
    }

    private static MateClawException conflict() {
        return new MateClawException(409, "询价单的状态或版本已变更，请刷新后核对");
    }

    private static Timestamp now() { return Timestamp.from(Instant.now()); }
}
