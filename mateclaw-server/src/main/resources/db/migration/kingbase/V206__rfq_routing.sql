CREATE TABLE mate_rfq_routing (
    workspace_id BIGINT PRIMARY KEY,
    version INTEGER NOT NULL,
    rules_json TEXT NOT NULL
);

ALTER TABLE mate_rfq_case ALTER COLUMN buyer_id DROP NOT NULL;
