package vip.mate.rfq;

import java.util.List;

public final class RfqModels {
    private RfqModels() {}

    public record Preference(boolean enabled, String customer, String keyword, String buyerUserId) {}
    public record Route(String kind, String value, String salesUserId, String buyerUserId) {}
    public record Routing(Integer version, List<Route> rules) {}
    public record Line(String line, String code, String name, String spec, String quantity, String unit, String brand) {}
    public record Inquiry(String inquiryNumber, String customer, String title, String round, String publishedAt,
                          String deadline, String currency, String taxIncluded, String taxRate, List<Line> lines, String salesUserId) {}
    public record Ingested(boolean matched, String id) {}
    public record Quote(String line, String supplier, String unitPrice) {}
    public enum Status {
        SALES_NEW, BUYER_SOURCING, SALES_REVIEW, DRAFT_CONFIRMED, SUBMIT_AUTHORIZED, SUBMITTED
    }
    public record CaseView(String id, String inquiryNumber, String customer, String title, String round,
                           String publishedAt, String deadline, String currency, String taxIncluded, String taxRate, List<Line> lines,
                           String salesUserId, String buyerUserId, Status status, int version,
                           List<Quote> procurementQuotes, List<Quote> quotes, String updatedAt, String portalReceipt) {}
    public record SupplierCandidate(String line, String supplier, String unitPrice, String currency, String quotedAt, boolean recent) {}
    public record Action(Integer version, List<Quote> quotes, String confirmation, String portalReceipt, String buyerUserId) {}
    public record Notice(String id, String caseId, String message, String createdAt, boolean read) {}
}
