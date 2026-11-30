package vip.mate.rfq;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;

import static vip.mate.rfq.RfqModels.*;

@Component
public class RfqQuoteHistory {
    private final JdbcTemplate db;

    public RfqQuoteHistory(JdbcTemplate db) { this.db = db; }

    void record(long workspace, CaseView entry, List<Quote> quotes) {
        Timestamp at = Timestamp.from(Instant.now());
        var rows = new ArrayList<Object[]>();
        for (int i = 0; i < entry.lines().size(); i++) {
            Line line = entry.lines().get(i);
            String key = key(entry.customer(), line);
            if (key == null) continue;
            Quote quote = quotes.get(i);
            rows.add(new Object[]{entry.id(), line.line(), workspace, Long.parseLong(entry.buyerUserId()),
                    Long.parseLong(entry.salesUserId()), key, quote.supplier(), normal(entry.currency()), taxBasis(entry), quote.unitPrice(), at});
        }
        if (!rows.isEmpty()) db.batchUpdate("""
                INSERT INTO mate_rfq_supplier_quote(case_id,line_key,workspace_id,buyer_id,sales_id,material_key,
                                                     supplier,currency,tax_basis,price,quoted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)
                """, rows);
    }

    List<SupplierCandidate> candidates(long workspace, long user, CaseView entry) {
        if (entry.buyerUserId() == null) return List.of();
        var keys = new LinkedHashSet<String>();
        entry.lines().forEach(line -> keys.add(key(entry.customer(), line)));
        keys.remove(null);
        if (keys.isEmpty()) return List.of();
        var params = new ArrayList<Object>();
        String currency = normal(entry.currency());
        String tax = taxBasis(entry);
        params.add(currency);
        params.add(tax);
        params.add(workspace);
        params.add(Long.parseLong(entry.buyerUserId()));
        params.add(entry.id());
        String scope = "";
        if (Long.parseLong(entry.buyerUserId()) != user) {
            scope = " AND sales_id=? ";
            params.add(user);
        }
        params.addAll(keys);
        String placeholders = String.join(",", Collections.nCopies(keys.size(), "?"));
        String sql = """
                SELECT * FROM (
                   SELECT latest_quote.*, ROW_NUMBER() OVER
                       (PARTITION BY material_key ORDER BY quoted_at DESC, supplier, case_id, line_key) AS candidate_position
                   FROM (
                       SELECT q.*, ROW_NUMBER() OVER (
                           PARTITION BY material_key,supplier ORDER BY CASE WHEN currency=? AND tax_basis=? THEN 0 ELSE 1 END,
                           quoted_at DESC, case_id, line_key) AS supplier_position
                       FROM mate_rfq_supplier_quote q WHERE workspace_id=? AND buyer_id=? AND case_id<>?
                """ + scope + " AND material_key IN (" + placeholders + ")) latest_quote WHERE supplier_position=1"
                + ") ranked WHERE candidate_position<=10 ORDER BY candidate_position";
        var byKey = new HashMap<String, List<SupplierCandidate>>();
        Instant since = Instant.now().minus(Duration.ofDays(30));
        db.query(sql, rs -> {
            Instant at = rs.getTimestamp("quoted_at").toInstant();
            String sourceCurrency = rs.getString("currency");
            boolean recent = !at.isBefore(since) && !currency.isEmpty() && currency.equals(sourceCurrency)
                    && !tax.isEmpty() && tax.equals(rs.getString("tax_basis"));
            byKey.computeIfAbsent(rs.getString("material_key"), ignored -> new ArrayList<>())
                    .add(new SupplierCandidate("", rs.getString("supplier"), recent ? rs.getString("price") : "",
                            sourceCurrency, at.toString(), recent));
        }, params.toArray());
        var result = new ArrayList<SupplierCandidate>();
        for (Line line : entry.lines()) {
            for (SupplierCandidate candidate : byKey.getOrDefault(key(entry.customer(), line), List.of())) {
                result.add(new SupplierCandidate(line.line(), candidate.supplier(), candidate.unitPrice(),
                        candidate.currency(), candidate.quotedAt(), candidate.recent()));
            }
        }
        return result;
    }

    /** Customer part numbers are unique only within the customer's own catalog. */
    private static String key(String customer, Line line) {
        if (line.unit().isBlank()) return null;
        List<String> fields;
        if (!line.code().isBlank()) fields = List.of("code", customer, line.code(), line.unit());
        else if (!line.spec().isBlank() && !line.name().isBlank()) fields = List.of("model", line.name(), line.brand(), line.spec(), line.unit());
        else return null;
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (String field : fields) {
                digest.update(normal(field).getBytes(StandardCharsets.UTF_8));
                digest.update((byte) 0);
            }
            return HexFormat.of().formatHex(digest.digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String taxBasis(CaseView view) {
        if ("未税".equals(view.taxIncluded())) return "EXCLUDING_TAX";
        if ("含税".equals(view.taxIncluded()) && view.taxRate() != null && !view.taxRate().isBlank()) {
            return "INCLUDING_TAX:" + normal(view.taxRate());
        }
        return "";
    }

    private static String normal(String value) { return value.strip().toUpperCase(Locale.ROOT); }
}
