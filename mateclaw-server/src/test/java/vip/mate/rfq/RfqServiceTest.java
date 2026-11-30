package vip.mate.rfq;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.support.TransactionTemplate;
import vip.mate.exception.MateClawException;

import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.*;
import static vip.mate.rfq.RfqModels.*;

class RfqServiceTest {
    JdbcTemplate db;
    RfqService service;
    TransactionTemplate tx;
    private final List<Quote> procurement = List.of(new Quote("10", "Acme", "12.30"));
    private final List<Quote> sales = List.of(new Quote("10", "Acme", "14.80"));

    @BeforeEach void setup() {
        var source = dataSource("MySQL");
        db = new JdbcTemplate(source);
        db.execute("CREATE TABLE mate_user(id BIGINT PRIMARY KEY,email VARCHAR(128), enabled BOOLEAN DEFAULT TRUE, deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE mate_workspace(id BIGINT PRIMARY KEY, deleted INT DEFAULT 0)");
        db.execute("CREATE TABLE mate_workspace_member(workspace_id BIGINT,user_id BIGINT, role VARCHAR(32), deleted INT DEFAULT 0)");
        db.update("INSERT INTO mate_workspace(id) VALUES(1),(2)");
        db.update("INSERT INTO mate_user(id) VALUES(1),(2),(3),(4),(5)");
        db.update("INSERT INTO mate_workspace_member(workspace_id,user_id,role) VALUES(1,1,'member'),(1,2,'member'),(1,3,'viewer'),(2,4,'member'),(1,5,'owner')");
        migration(source, "h2");
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        service = new RfqService(db, new ObjectMapper(), new RfqQuoteHistory(db), false);
    }

    @Test void matchesOnlyTheAssignedSellerAndHidesCaseFromBuyerUntilHandoff() {
        assertThat(atomic(() -> service.ingest(1, sample("RFQ-1","CNY"))).matched()).isFalse();
        enable();
        assertThat(atomic(() -> service.ingest(1, sample("RFQ-1", "CNY"))).matched()).isTrue();
        assertThat(service.cases(1,1)).hasSize(1);
        assertThat(service.cases(1,2)).isEmpty();
        String caseId = service.cases(1,1).getFirst().id();
        assertThatThrownBy(() -> service.get(1,2,caseId)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> service.get(2,1,caseId)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> service.get(2,4,caseId)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> service.savePreference(1,1,new Preference(true,"","","4"))).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> service.savePreference(1,3,new Preference(true,"","","2"))).isInstanceOf(MateClawException.class);
        service.savePreference(1,1,new Preference(true,"unrelated","","2"));
        assertThat(atomic(() -> service.ingest(1, sample("RFQ-other","CNY"))).matched()).isFalse();
        assertThat(service.notifications(1,2,null)).isEmpty();
        var notification = service.notifications(1,1,null).getFirst();
        service.readNotice(1,2,notification.id());
        assertThat(service.notifications(1,1,null).getFirst().read()).isFalse();
        service.readNotice(1,1,notification.id());
        assertThat(service.notifications(1,1,"0").getFirst().read()).isTrue();
    }

    @Test void onlyWorkspaceAdministratorsCanEditRoutingAndStaleChangesAreRejected() {
        var customer = new Route("CUSTOMER","Example Company","1","2");
        var change = new Routing(0,List.of(customer));
        assertThat(atomic(() -> service.routes(1,5)).rules()).isEmpty();
        assertThatThrownBy(() -> atomic(() -> service.saveRoutes(1,1,change))).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> service.routes(1,1)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> atomic(() -> service.saveRoutes(2,5,change))).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> atomic(() -> service.saveRoutes(1,5,new Routing(0,List.of(customer,customer))))).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> atomic(() -> service.saveRoutes(1,5,new Routing(0,List.of(new Route("CUSTOMER","other","4",null)))))).isInstanceOf(MateClawException.class);
        assertThat(atomic(() -> service.saveRoutes(1,5,change)).version()).isOne();
        assertThatThrownBy(() -> atomic(() -> service.saveRoutes(1,5,new Routing(0,List.of()))))
                .isInstanceOfSatisfying(MateClawException.class,e -> assertThat(e.getCode()).isEqualTo(409));
        var controller = new RfqController(service,new ObjectMapper(),"a".repeat(32),1);
        assertThatThrownBy(() -> controller.adapterRoutes("bad")).isInstanceOf(MateClawException.class);
        assertThat(controller.adapterRoutes("a".repeat(32)).getData().rules()).containsExactly(customer);
        assertThat(atomic(() -> service.saveRoutes(1,5,new Routing(1,List.of()))).rules()).isEmpty();
        assertThat(atomic(() -> service.ingest(1,sample("X","CNY"))).matched()).isFalse();
    }

    @Test void serverSelectsExactInquiryBeforeCustomerAndVerifiesOwnerAtDelivery() {
        var customer = new Route("CUSTOMER","Example Company","2",null);
        var exact = new Route("INQUIRY","EXACT","1","2");
        atomic(() -> service.saveRoutes(1,5,new Routing(0,List.of(customer,exact))));
        atomic(() -> service.savePreference(1,1,new Preference(true,"","","5")));
        assertThatThrownBy(() -> atomic(() -> service.ingest(1,sample("OTHER","CNY"))))
                .isInstanceOfSatisfying(MateClawException.class,e -> assertThat(e.getCode()).isEqualTo(409));
        String id = atomic(() -> service.ingest(1,sample("EXACT","CNY"))).id();
        assertThat(service.get(1,1,id).buyerUserId()).isEqualTo("2");
        atomic(() -> service.saveRoutes(1,5,new Routing(1,List.of(customer))));
        assertThatThrownBy(() -> atomic(() -> service.ingest(1,sample("EXACT","CNY")))).isInstanceOf(MateClawException.class);
        assertThat(service.notifications(1,1,null)).hasSize(1);
    }

    @Test void saleMayChoosePurchaseRecipientAtHandoffWhenNoDefaultExists() {
        atomic(() -> service.saveRoutes(1,5,new Routing(0,List.of(new Route("CUSTOMER","Example Company","1",null)))));
        atomic(() -> service.savePreference(1,1,new Preference(true,"","",null)));
        String id = atomic(() -> service.ingest(1,sample("NOBUYER","CNY"))).id();
        assertThat(service.get(1,1,id).buyerUserId()).isNull();
        assertThat(service.candidates(1,1,id)).isEmpty();
        assertThatThrownBy(() -> action(id,1,"handoff",1,null,null,null)).isInstanceOf(MateClawException.class);
        assertThat(atomic(() -> service.act(1,1,id,"handoff",new Action(1,null,null,null,"2"))).buyerUserId()).isEqualTo("2");
    }

    @Test void separateConfirmationsBindTheReviewedRevisionAndPreserveProcurementCost() {
        enable();
        var item = atomic(() -> service.ingest(1, sample("RFQ-2","CNY")));
        String id = item.id();
        action(id,1,"handoff",1,null,null,null);
        assertThatThrownBy(() -> action(id,1,"return-quote",2,procurement,null,null)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> action(id,2,"return-quote",2,List.of(new Quote("20","Acme","3")),null,null)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> action(id,2,"return-quote",2,List.of(new Quote("10","Acme","-1")),null,null)).isInstanceOf(MateClawException.class);
        action(id,2,"return-quote",2,procurement,null,null);
        assertThatThrownBy(() -> action(id,1,"authorize-submit",3,null,"RFQ-2",null)).isInstanceOf(MateClawException.class);
        assertThat(action(id,1,"confirm-draft",3,null,null,null).status()).isEqualTo(Status.DRAFT_CONFIRMED);
        var edited = action(id,1,"save-draft",4,sales,null,null);
        assertThat(edited.status()).isEqualTo(Status.SALES_REVIEW);
        assertThat(edited.procurementQuotes()).isEqualTo(procurement);
        assertThat(edited.quotes()).isEqualTo(sales);
        assertThatThrownBy(() -> action(id,1,"authorize-submit",4,null,"RFQ-2",null)).isInstanceOf(MateClawException.class);
        action(id,1,"confirm-draft",5,null,null,null);
        assertThatThrownBy(() -> action(id,1,"authorize-submit",6,null,"other",null)).isInstanceOf(MateClawException.class);
        var authorized = action(id,1,"authorize-submit",6,null,"RFQ-2",null);
        assertThat(authorized.status()).isEqualTo(Status.SUBMIT_AUTHORIZED);
        assertThat(authorized.portalReceipt()).isEmpty();
        assertThatThrownBy(() -> action(id,1,"record-submitted",7,null,null,"")).isInstanceOf(MateClawException.class);
        assertThat(action(id,1,"record-submitted",7,null,null,"Portal Ref 6").status()).isEqualTo(Status.SUBMITTED);
        assertThat(service.notifications(1,1,null)).hasSize(2);
        assertThat(service.notifications(1,2,null)).hasSize(2);
    }

    @Test void simultaneousRedeliveryAndHandoffCreateOneCaseAndOneNoticePerHop() throws Exception {
        enable();
        var start = new CountDownLatch(1);
        try (var threads = Executors.newFixedThreadPool(2)) {
            Callable<String> ingest = () -> {
                start.await(5,TimeUnit.SECONDS);
                return atomic(() -> service.ingest(1,sample("RFQ-3","CNY"))).id();
            };
            var a = threads.submit(ingest);
            var b = threads.submit(ingest);
            start.countDown();
            String id = a.get(6,TimeUnit.SECONDS);
            assertThat(b.get(6,TimeUnit.SECONDS)).isEqualTo(id);
            assertThat(service.notifications(1,1,null)).hasSize(1);
            Callable<Boolean> handoff = () -> {
                try { action(id,1,"handoff",1,null,null,null); return true; }
                catch (MateClawException ex) { assertThat(ex.getCode()).isEqualTo(409); return false; }
            };
            var ha = threads.submit(handoff);
            var hb = threads.submit(handoff);
            assertThat(List.of(ha.get(6,TimeUnit.SECONDS),hb.get(6,TimeUnit.SECONDS))).containsExactlyInAnyOrder(true,false);
            assertThat(service.notifications(1,2,null)).hasSize(1);
        }
    }

    @Test void historicalSupplierPriceDependsOnCurrencyAndAge() {
        enable();
        String old = atomic(() -> service.ingest(1,sample("old","CNY"))).id();
        action(old,1,"handoff",1,null,null,null);
        action(old,2,"return-quote",2,procurement,null,null);
        String newCase = atomic(() -> service.ingest(1,sample("new","CNY"))).id();
        action(newCase,1,"handoff",1,null,null,null);
        var match = service.candidates(1,2,newCase).getFirst();
        assertThat(match.recent()).isTrue();
        assertThat(match.unitPrice()).isEqualTo("12.30");
        String other = atomic(() -> service.ingest(1,sample("foreign","USD"))).id();
        action(other,1,"handoff",1,null,null,null);
        assertThat(service.candidates(1,2,other).getFirst().unitPrice()).isEmpty();
        db.update("UPDATE mate_rfq_supplier_quote SET quoted_at=?", Timestamp.from(Instant.now().minus(Duration.ofDays(31))));
        var stale = service.candidates(1,2,newCase).getFirst();
        assertThat(stale.supplier()).isEqualTo("Acme");
        assertThat(stale.recent()).isFalse();
        assertThat(stale.unitPrice()).isEmpty();
        db.update("UPDATE mate_workspace_member SET deleted=1 WHERE user_id=2");
        assertThatThrownBy(() -> service.candidates(1,2,newCase)).isInstanceOf(MateClawException.class);
    }

    @Test void offlineMailUsesVerifiedRecipientAndNeverRedeliversAnAmbiguousReceipt() throws Exception {
        service = new RfqService(db, new ObjectMapper(), new RfqQuoteHistory(db), true);
        enable();
        db.update("UPDATE mate_user SET email='seller@example.invalid' WHERE id=1");
        new RfqMailDispatcher(db,new ObjectMapper(),"", "",587,"","","").deliverPending();
        var smtp = org.mockito.Mockito.mock(jakarta.mail.Transport.class);
        var mail = new RfqMailDispatcher(db,new ObjectMapper(),"{\"1\":\"seller@example.invalid\"}","mail.example.invalid",587,"","","robot@example.invalid") {
            @Override jakarta.mail.Transport transport() { return smtp; }
        };
        atomic(() -> service.ingest(1,sample("PRIVATE-1","CNY")));
        mail.deliverPending();
        mail.deliverPending();
        var delivered = org.mockito.ArgumentCaptor.forClass(jakarta.mail.Message.class);
        org.mockito.Mockito.verify(smtp).sendMessage(delivered.capture(),org.mockito.ArgumentMatchers.any());
        assertThat(delivered.getValue().getAllRecipients()).extracting(Object::toString).containsExactly("seller@example.invalid");
        assertThat(delivered.getValue().getContent().toString()).doesNotContain("PRIVATE-1","Example Company");
        assertThat(db.queryForObject("SELECT mail_state FROM mate_rfq_notice", String.class)).isEqualTo("SENT");
        org.mockito.Mockito.doThrow(new jakarta.mail.MessagingException("unknown")).when(smtp)
                .sendMessage(org.mockito.ArgumentMatchers.any(),org.mockito.ArgumentMatchers.any());
        atomic(() -> service.ingest(1,sample("PRIVATE-2","CNY")));
        mail.deliverPending();
        mail.deliverPending();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM mate_rfq_notice WHERE mail_state='UNCERTAIN'",Integer.class)).isOne();
        db.update("UPDATE mate_user SET email='someone-else@example.invalid' WHERE id=1");
        atomic(() -> service.ingest(1,sample("PRIVATE-3","CNY")));
        mail.deliverPending();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM mate_rfq_notice WHERE mail_state='SKIPPED'",Integer.class)).isOne();
        org.mockito.Mockito.verify(smtp,org.mockito.Mockito.times(2)).sendMessage(org.mockito.ArgumentMatchers.any(),org.mockito.ArgumentMatchers.any());
    }

    @Test void adapterKeyCannotChooseAnotherWorkspaceOrCreateCasesWhenUnconfigured() {
        var controller = new RfqController(service,new ObjectMapper(),"a".repeat(32),1);
        var req = new org.springframework.mock.web.MockHttpServletRequest();
        req.setContent(new byte[]{123});
        assertThatThrownBy(() -> controller.ingest("wrong",req)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> new RfqController(service,new ObjectMapper(),"",1).ingest("",req)).isInstanceOf(MateClawException.class);
        assertThatThrownBy(() -> new RfqController(service,new ObjectMapper(),"a".repeat(32),0).ingest("a".repeat(32),req)).isInstanceOf(MateClawException.class);
    }

    @Test void portalIntakeAndWebRequestsUseTheirOwnIdentities() throws Exception {
        enable();
        var json = new ObjectMapper();
        var controller = new RfqController(service,json,"test-rfq-key-abcdefghijklmnopqrstuvwxyz",1);
        var req = new org.springframework.mock.web.MockHttpServletRequest();
        req.setContent(json.writeValueAsBytes(sample("HTTP-RFQ-1","CNY")));
        var response = controller.ingest("test-rfq-key-abcdefghijklmnopqrstuvwxyz",req);
        assertThat(response.getCode()).isEqualTo(200);
        assertThat(response.getData().matched()).isTrue();
        var auth = new org.springframework.security.authentication.UsernamePasswordAuthenticationToken("display-name", null,List.of());
        auth.setDetails(1L);
        assertThat(controller.cases(1,auth).getData()).extracting(CaseView::inquiryNumber).containsExactly("HTTP-RFQ-1");
        auth.setDetails(2L);
        assertThat(controller.cases(1,auth).getData()).isEmpty();
        assertThatThrownBy(() -> controller.detail(1,null,response.getData().id())).isInstanceOf(MateClawException.class);
    }

    @ParameterizedTest @ValueSource(strings={"h2","kingbase","mysql"})
    void newSchemaBuildsInCorrespondingSqlMode(String dialect) {
        migration(dataSource(dialect.equals("kingbase")?"PostgreSQL":"MySQL"),dialect);
    }

    @Test void existingV203AndEmptyDatabaseMigrateWithTheEntireH2Chain(@org.junit.jupiter.api.io.TempDir java.nio.file.Path temp) {
        for (boolean upgrade : List.of(true,false)) {
            var ds = dataSource("MySQL");
            if (upgrade) {
                var original = dataSource("MySQL");
                schema(original).target("203").load().migrate();
                JdbcTemplate originalJdbc = new JdbcTemplate(original);
                originalJdbc.update("CREATE TABLE rfq_upgrade_canary(value_before VARCHAR(30))");
                originalJdbc.update("INSERT INTO rfq_upgrade_canary VALUES('existing')");
                String snapshot = temp.resolve("v203.sql").toString().replace("'", "''");
                originalJdbc.execute("SCRIPT TO '" + snapshot + "'");
                new JdbcTemplate(ds).execute("RUNSCRIPT FROM '" + snapshot + "'");
            }
            schema(ds).load().migrate();
            assertThat(new JdbcTemplate(ds).queryForObject("SELECT COUNT(*) FROM mate_rfq_case",Long.class)).isZero();
            if (upgrade) assertThat(new JdbcTemplate(ds).queryForObject("SELECT value_before FROM rfq_upgrade_canary",String.class)).isEqualTo("existing");
        }
    }

    private org.flywaydb.core.api.configuration.FluentConfiguration schema(DriverManagerDataSource ds) {
        return Flyway.configure().dataSource(ds).placeholderReplacement(false).locations("classpath:db/migration/h2");
    }

    private DriverManagerDataSource dataSource(String mode) {
        return new DriverManagerDataSource("jdbc:h2:mem:"+UUID.randomUUID()+";DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;MODE="+mode,"sa","");
    }

    private void migration(DriverManagerDataSource ds,String dialect) {
        new ResourceDatabasePopulator(new ClassPathResource("db/migration/"+dialect+"/V204__rfq_workflow.sql"),
                new ClassPathResource("db/migration/"+dialect+"/V206__rfq_routing.sql")).execute(ds);
    }

    private void enable() {
        atomic(() -> service.saveRoutes(1,5,new Routing(0,List.of(new Route("CUSTOMER","Example Company","1",null)))));
        atomic(() -> service.savePreference(1,1,new Preference(true,"COMPANY","mt-5","2")));
    }
    private Inquiry sample(String number,String currency) {
        return new Inquiry(number,"Example Company","Wireless","1","","",currency,"未税","",
                List.of(new Line("10","code","AP","MT-5","2","EA","X")),"1");
    }

    private CaseView action(String id,long user,String name,int version,List<Quote> quotes,String confirmation,String receipt) {
        return atomic(() -> service.act(1,user,id,name,new Action(version,quotes,confirmation,receipt,null)));
    }

    private <T> T atomic(Supplier<T> call) { return tx.execute(status -> call.get()); }
}
