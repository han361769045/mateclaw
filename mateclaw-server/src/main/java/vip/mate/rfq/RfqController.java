package vip.mate.rfq;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
import vip.mate.common.result.R;
import vip.mate.exception.MateClawException;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;

import static vip.mate.rfq.RfqModels.*;

@RestController
@RequestMapping("/api/v1/rfq")
public class RfqController {
    private static final int MAX_FEED_BYTES = 16 * 1024 * 1024;
    private final RfqService service;
    private final ObjectMapper json;
    private final byte[] ingestKey;
    private final long ingestWorkspace;

    public RfqController(RfqService service, ObjectMapper json, @Value("${GSCM_WORKFLOW_INGEST_KEY:}") String ingestKey,
                         @Value("${GSCM_WORKFLOW_WORKSPACE_ID:0}") long ingestWorkspace) {
        this.service = service;
        this.json = json;
        this.ingestKey = ingestKey.getBytes(StandardCharsets.UTF_8);
        this.ingestWorkspace = ingestWorkspace;
    }

    @PostMapping(path="/ingest", consumes="application/json")
    public R<Ingested> ingest(@RequestHeader(value="X-RFQ-Adapter-Key", required=false) String key,
                              HttpServletRequest request) throws IOException {
        checkAdapterKey(key);
        // Authenticate before buffering business data. A chunked upload has no Content-Length.
        if (request.getContentLengthLong() > MAX_FEED_BYTES) throw new MateClawException(413, "询价单数据过大");
        byte[] payload = request.getInputStream().readNBytes(MAX_FEED_BYTES + 1);
        if (payload.length > MAX_FEED_BYTES) throw new MateClawException(413, "询价单数据过大");
        try {
            return R.ok(service.ingest(ingestWorkspace, json.readValue(payload, Inquiry.class)));
        } catch (JsonProcessingException invalidJson) {
            throw RfqValidation.bad("询价单 JSON 格式无效");
        }
    }

    private void checkAdapterKey(String key) {
        if (ingestKey.length < 32 || ingestWorkspace <= 0) throw new MateClawException(503, "询价接收端尚未配置");
        if (key == null || !MessageDigest.isEqual(ingestKey, key.getBytes(StandardCharsets.UTF_8))) {
            throw new MateClawException(401, "适配器身份无效");
        }
    }

    @GetMapping("/adapter/routes")
    public R<Routing> adapterRoutes(@RequestHeader(value="X-RFQ-Adapter-Key", required=false) String key) {
        checkAdapterKey(key);
        return R.ok(service.readRouting(ingestWorkspace));
    }

    @GetMapping("/routes")
    public R<Routing> routes(@RequestParam long workspaceId, Authentication auth) {
        return R.ok(service.routes(workspaceId, actor(auth)));
    }

    @PutMapping("/routes")
    public R<Routing> saveRoutes(@RequestParam long workspaceId, Authentication auth, @RequestBody Routing routing) {
        return R.ok(service.saveRoutes(workspaceId, actor(auth), routing));
    }

    @GetMapping("/preference")
    public R<Preference> preference(@RequestParam long workspaceId, Authentication auth) {
        return R.ok(service.preference(workspaceId, actor(auth)));
    }

    @PutMapping("/preference")
    public R<Preference> preference(@RequestParam long workspaceId, Authentication auth, @RequestBody Preference preference) {
        return R.ok(service.savePreference(workspaceId, actor(auth), preference));
    }

    @GetMapping("/cases")
    public R<List<CaseView>> cases(@RequestParam long workspaceId, Authentication auth) {
        return R.ok(service.cases(workspaceId, actor(auth)));
    }

    @GetMapping("/cases/{id}")
    public R<CaseView> detail(@RequestParam long workspaceId, Authentication auth, @PathVariable String id) {
        return R.ok(service.get(workspaceId, actor(auth), id));
    }

    @GetMapping("/cases/{id}/candidates")
    public R<List<SupplierCandidate>> candidates(@RequestParam long workspaceId, Authentication auth, @PathVariable String id) {
        return R.ok(service.candidates(workspaceId, actor(auth), id));
    }

    @PostMapping("/cases/{id}/{action}")
    public R<CaseView> act(@RequestParam long workspaceId, Authentication auth, @PathVariable String id,
                           @PathVariable String action, @RequestBody Action body) {
        return R.ok(service.act(workspaceId, actor(auth), id, action, body));
    }

    @GetMapping("/notifications")
    public R<List<Notice>> notifications(@RequestParam long workspaceId, Authentication auth,
                                         @RequestParam(required=false) String after) {
        return R.ok(service.notifications(workspaceId, actor(auth), after));
    }

    @PostMapping("/notifications/{id}/read")
    public R<Void> read(@RequestParam long workspaceId, Authentication auth, @PathVariable String id) {
        service.readNotice(workspaceId, actor(auth), id);
        return R.ok();
    }

    private static long actor(Authentication auth) {
        if (auth == null || !auth.isAuthenticated() || !(auth.getDetails() instanceof Long id)) {
            throw new MateClawException(401, "请使用本人账号登录");
        }
        return id;
    }
}
