package vip.mate.rfq;

import vip.mate.exception.MateClawException;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;

import static vip.mate.rfq.RfqModels.*;

final class RfqValidation {
    private RfqValidation() {}

    static String text(String value, int max, boolean required) {
        String cleaned = value == null ? "" : value.strip();
        if ((required && cleaned.isEmpty()) || cleaned.length() > max || cleaned.indexOf(0) >= 0) {
            throw bad("字段缺失、过长或格式不正确");
        }
        return cleaned;
    }

    static long id(String value) {
        try {
            long parsed = Long.parseLong(value);
            if (parsed > 0 && Long.toString(parsed).equals(value)) return parsed;
        } catch (NumberFormatException ignored) {
            // Return a field error without echoing the submitted identifier.
        }
        throw bad("用户或消息标识无效");
    }

    static Inquiry normalize(Inquiry input) {
        if (input == null || input.lines() == null || input.lines().isEmpty() || input.lines().size() > 1000) {
            throw bad("询价单需要 1 到 1000 行真实物料");
        }
        var lines = new ArrayList<Line>();
        var lineNumbers = new HashSet<String>();
        for (Line row : input.lines()) {
            if (row == null) throw bad("物料行为空");
            String line = text(row.line(), 64, true);
            if (!lineNumbers.add(line)) throw bad("物料行号重复");
            String code = text(row.code(), 256, false);
            String name = text(row.name(), 512, false);
            if (code.isEmpty() && name.isEmpty()) throw bad("缺少物料品名或料号");
            lines.add(new Line(line, code, name, text(row.spec(), 2000, false), text(row.quantity(), 64, true),
                    text(row.unit(), 64, false), text(row.brand(), 256, false)));
        }
        return new Inquiry(text(input.inquiryNumber(), 128, true), text(input.customer(), 240, true),
                text(input.title(), 512, false), text(input.round(), 64, false), text(input.publishedAt(), 64, false),
                text(input.deadline(), 64, false), text(input.currency(), 64, false), text(input.taxIncluded(), 32, false),
                text(input.taxRate(), 32, false), List.copyOf(lines),
                Long.toString(id(input.salesUserId())));
    }

    static boolean matches(Preference preference, Inquiry inquiry) {
        if (!preference.enabled() || !contains(inquiry.customer(), preference.customer())) return false;
        String keyword = preference.keyword();
        if (keyword.isEmpty() || contains(inquiry.inquiryNumber(), keyword) || contains(inquiry.title(), keyword)) return true;
        return inquiry.lines().stream().anyMatch(row -> List.of(row.code(), row.name(), row.spec(), row.brand())
                .stream().anyMatch(field -> contains(field, keyword)));
    }

    private static boolean contains(String haystack, String needle) {
        return haystack.toLowerCase(Locale.ROOT).contains(needle.toLowerCase(Locale.ROOT));
    }

    /** Require one price per portal line, then put prices in the original customer line order. */
    static List<Quote> quotes(List<Line> expected, List<Quote> supplied) {
        if (supplied == null || supplied.size() != expected.size()) throw bad("请为每个物料行填写供应商和单价");
        var byLine = new LinkedHashMap<String, Quote>();
        for (Quote quote : supplied) {
            if (quote == null) throw bad("报价行为空");
            String line = text(quote.line(), 64, true);
            String price = text(quote.unitPrice(), 20, true);
            if (!price.matches("[0-9]{1,12}(\\.[0-9]{1,6})?") || new BigDecimal(price).signum() <= 0) {
                throw bad("单价应为正数，最多 12 位整数和 6 位小数");
            }
            Quote row = new Quote(line, text(quote.supplier(), 240, true), price);
            if (byLine.put(line, row) != null) throw bad("物料报价行号重复");
        }
        return expected.stream().map(row -> {
            Quote quote = byLine.get(row.line());
            if (quote == null) throw bad("报价行号与客户物料不一致");
            return quote;
        }).toList();
    }

    static MateClawException bad(String reason) {
        return new MateClawException(400, reason);
    }
}
