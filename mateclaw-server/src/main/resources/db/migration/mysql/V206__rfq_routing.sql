CREATE TABLE mate_rfq_routing (
    workspace_id BIGINT PRIMARY KEY,
    version INTEGER NOT NULL,
    rules_json LONGTEXT NOT NULL
);

ALTER TABLE mate_rfq_case MODIFY COLUMN buyer_id BIGINT NULL;
