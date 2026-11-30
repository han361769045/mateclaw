\set ON_ERROR_STOP on
BEGIN;

-- This is an offline upgrade step for the former RFQ release, not a Flyway migration.
-- Refuse a database with different migration files at these version numbers.
DO $$
BEGIN
    IF (SELECT array_agg(script::text ORDER BY version)
          FROM mateclaw.flyway_schema_history
         WHERE version IN ('204', '205', '206') AND success AND type = 'SQL')
        IS DISTINCT FROM ARRAY['V204__rfq_workflow.sql', 'V205__rfq_desk_tool.sql', 'V206__rfq_routing.sql']
       OR (SELECT count(*) FROM mateclaw.flyway_schema_history WHERE version IN ('204', '205', '206')) <> 3
    THEN
        RAISE EXCEPTION 'Expected the three applied legacy RFQ migrations. No changes made.';
    END IF;
END
$$;

-- RESTRICT is the default: a dependency outside these tables aborts the transaction.
DROP TABLE mateclaw.mate_rfq_supplier_quote, mateclaw.mate_rfq_notice,
    mateclaw.mate_rfq_case, mateclaw.mate_rfq_preference, mateclaw.mate_rfq_routing;

DELETE FROM mateclaw.mate_agent_tool WHERE tool_name = 'RfqDeskTool';
DELETE FROM mateclaw.mate_tool
 WHERE id = 1000001205 AND name = 'RfqDeskTool' AND bean_name = 'rfqDeskTool';
DELETE FROM mateclaw.flyway_schema_history
 WHERE (version, script) IN (
    ('204', 'V204__rfq_workflow.sql'),
    ('205', 'V205__rfq_desk_tool.sql'),
    ('206', 'V206__rfq_routing.sql')
 ) AND success AND type = 'SQL';

COMMIT;
