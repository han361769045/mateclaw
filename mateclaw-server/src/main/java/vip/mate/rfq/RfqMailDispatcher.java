package vip.mate.rfq;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.mail.Message;
import jakarta.mail.MessagingException;
import jakarta.mail.Session;
import jakarta.mail.Transport;
import jakarta.mail.internet.InternetAddress;
import jakarta.mail.internet.MimeMessage;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;

/** A notice and its mail intent share one transaction. SMTP runs after commit, without database locks. */
@Component
@ConditionalOnProperty(name="GSCM_WORKFLOW_MAIL_ENABLED", havingValue="true")
public class RfqMailDispatcher {
    private static final Logger log = LoggerFactory.getLogger(RfqMailDispatcher.class);
    private final JdbcTemplate db;
    private final Map<String,String> verified;
    private final Session session;
    private final String host;
    private final int port;
    private final String user;
    private final String pass;
    private final InternetAddress sender;

    public RfqMailDispatcher(JdbcTemplate db, ObjectMapper json,
            @Value("${GSCM_WORKFLOW_MAIL_RECIPIENTS:}") String recipients,
            @Value("${GSCM_SMTP_HOST:}") String host, @Value("${GSCM_SMTP_PORT:587}") int port,
            @Value("${GSCM_SMTP_USER:}") String user, @Value("${GSCM_SMTP_PASS:}") String pass,
            @Value("${GSCM_MAIL_FROM:}") String from) {
        this.db = db;
        this.host = host;
        this.port = port;
        this.user = user;
        this.pass = pass;
        Map<String,String> validRecipients;
        InternetAddress validSender;
        try {
            validRecipients = Map.copyOf(json.readValue(recipients, new TypeReference<Map<String,String>>() {}));
            var distinct = new HashSet<String>();
            for (var entry : validRecipients.entrySet()) {
                RfqValidation.id(entry.getKey());
                String address = address(entry.getValue()).getAddress();
                if (!distinct.add(address.toLowerCase(Locale.ROOT))) throw new IllegalArgumentException();
            }
            validSender = address(from);
            if (host.isBlank() || validRecipients.isEmpty() || port < 1 || port > 65535 || user.isBlank() != pass.isBlank()) {
                throw new IllegalArgumentException();
            }
        } catch (Exception invalid) {
            // Configuration strings contain personal addresses and can contain SMTP credentials.
            log.warn("RFQ personal mail paused: check verified recipients, sender and SMTP settings. In-app notices stay available.");
            validRecipients = Map.of();
            validSender = null;
        }
        verified = validRecipients;
        sender = validSender;
        Properties props = new Properties();
        props.setProperty("mail.smtp.connectiontimeout","5000");
        props.setProperty("mail.smtp.timeout","7000");
        props.setProperty("mail.smtp.writetimeout","7000");
        props.setProperty("mail.smtp.ssl.checkserveridentity","true");
        if (port == 465) props.setProperty("mail.smtp.ssl.enable","true");
        else {
            props.setProperty("mail.smtp.starttls.enable","true");
            props.setProperty("mail.smtp.starttls.required","true");
        }
        props.setProperty("mail.smtp.auth",Boolean.toString(!user.isBlank()));
        session = Session.getInstance(props);
    }

    private static InternetAddress address(String input) throws MessagingException {
        InternetAddress mailbox = new InternetAddress(input, true);
        mailbox.validate();
        if (mailbox.isGroup() || !input.equals(mailbox.getAddress()) || input.contains("\r") || input.contains("\n")) {
            throw new MessagingException("Expected one mailbox");
        }
        return mailbox;
    }

    @Scheduled(fixedDelay=30000, initialDelay=10000)
    public void deliverPending() {
        if (sender == null) return;
        Timestamp now = Timestamp.from(Instant.now());
        List<Long> batch = db.queryForList("""
                SELECT id FROM mate_rfq_notice WHERE mail_state='PENDING' AND mail_after<=? ORDER BY id LIMIT 5
                """,Long.class, now);
        for (long id : batch) {
            if (db.update("""
                    UPDATE mate_rfq_notice SET mail_state='SENDING',mail_attempts=mail_attempts+1
                    WHERE id=? AND mail_state='PENDING' AND mail_after<=?
                    """, id, now) == 1) deliver(id);
        }
    }

    private record Recipient(String userId,String email) {}

    private void deliver(long id) {
        var recipients = db.query("""
                SELECT DISTINCT u.id,u.email FROM mate_rfq_notice n
                JOIN mate_user u ON n.recipient_id=u.id AND u.enabled=TRUE AND u.deleted=0
                JOIN mate_workspace_member m ON m.workspace_id=n.workspace_id AND m.user_id=u.id AND m.deleted=0
                JOIN mate_workspace w ON w.id=m.workspace_id AND w.deleted=0
                WHERE n.id=? AND n.is_read=FALSE
                """, (rs,i)-> new Recipient(rs.getString("id"), rs.getString("email")),id);
        Recipient person = recipients.isEmpty()?null:recipients.getFirst();
        String address = person == null ? null : verified.get(person.userId());
        if (address == null || !address.equals(person.email())) {
            finish(id,"SKIPPED");
            return;
        }
        Transport transport = null;
        boolean sentToTransport = false;
        try {
            var message = new MimeMessage(session);
            message.setFrom(sender);
            message.setRecipient(Message.RecipientType.TO,address(address));
            message.setSubject("MateClaw 询价工作流待办","UTF-8");
            message.setText("你有一条新的询价工作流待办。请用本人账号登录公司 MateClaw，在询价工作流中查看。","UTF-8");
            message.saveChanges();
            transport = transport();
            transport.connect(host,port,user.isBlank()?null:user,pass.isBlank()?null:pass);
            sentToTransport = true;
            transport.sendMessage(message,message.getAllRecipients());
            finish(id,"SENT");
        } catch (MessagingException ex) {
            if (sentToTransport) {
                finish(id,"UNCERTAIN");
                log.warn("RFQ mail acknowledgement uncertain for notice {}; verify SMTP delivery before retry",id);
            } else {
                db.update("""
                        UPDATE mate_rfq_notice SET mail_state=CASE WHEN mail_attempts>=5 THEN 'FAILED' ELSE 'PENDING' END,
                        mail_after=? WHERE id=? AND mail_state='SENDING'
                        """, Timestamp.from(Instant.now().plus(Duration.ofMinutes(5))),id);
                log.warn("RFQ mail connection failed for notice {} before delivery",id);
            }
        } finally {
            if (transport != null) try { transport.close(); } catch (MessagingException ignored) {}
        }
    }

    Transport transport() throws MessagingException { return session.getTransport("smtp"); }

    private void finish(long id,String state) {
        db.update("UPDATE mate_rfq_notice SET mail_state=? WHERE id=? AND mail_state='SENDING'",state,id);
    }
}
