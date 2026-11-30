CREATE TABLE mate_rfq_preference (
    workspace_id BIGINT NOT NULL,
    sales_id BIGINT NOT NULL,
    enabled BOOLEAN NOT NULL,
    customer_filter VARCHAR(240) NOT NULL,
    keyword_filter VARCHAR(240) NOT NULL,
    buyer_id BIGINT,
    PRIMARY KEY (workspace_id, sales_id)
);
CREATE TABLE mate_rfq_case (
    id VARCHAR(36) PRIMARY KEY,
    workspace_id BIGINT NOT NULL,
    inquiry_number VARCHAR(128) NOT NULL,
    inquiry_round VARCHAR(64) NOT NULL,
    inquiry_json MEDIUMTEXT NOT NULL,
    sales_id BIGINT NOT NULL,
    buyer_id BIGINT NOT NULL,
    status VARCHAR(32) NOT NULL,
    version INTEGER NOT NULL,
    procurement_json MEDIUMTEXT NOT NULL,
    quote_json MEDIUMTEXT NOT NULL,
    portal_receipt VARCHAR(512) NOT NULL,
    updated_at TIMESTAMP NOT NULL,
    CONSTRAINT uq_rfq_round UNIQUE (workspace_id, inquiry_number, inquiry_round)
);
CREATE INDEX idx_rfq_sales ON mate_rfq_case (workspace_id, sales_id, updated_at);
CREATE INDEX idx_rfq_buyer ON mate_rfq_case (workspace_id, buyer_id, updated_at);
CREATE TABLE mate_rfq_notice (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    workspace_id BIGINT NOT NULL,
    recipient_id BIGINT NOT NULL,
    case_id VARCHAR(36) NOT NULL,
    message VARCHAR(512) NOT NULL,
    created_at TIMESTAMP NOT NULL,
    is_read BOOLEAN NOT NULL,
    mail_state VARCHAR(16) NOT NULL,
    mail_attempts INTEGER NOT NULL DEFAULT 0,
    mail_after TIMESTAMP NOT NULL,
    FOREIGN KEY (case_id) REFERENCES mate_rfq_case(id)
);
CREATE INDEX idx_rfq_mail ON mate_rfq_notice (mail_state, mail_after);
CREATE INDEX idx_rfq_notice ON mate_rfq_notice (workspace_id, recipient_id, id);
CREATE TABLE mate_rfq_supplier_quote (
    case_id VARCHAR(36) NOT NULL,
    line_key VARCHAR(64) NOT NULL,
    workspace_id BIGINT NOT NULL,
    buyer_id BIGINT NOT NULL,
    sales_id BIGINT NOT NULL,
    material_key CHAR(64) NOT NULL,
    supplier VARCHAR(240) NOT NULL,
    currency VARCHAR(64) NOT NULL,
    tax_basis VARCHAR(80) NOT NULL,
    price VARCHAR(20) NOT NULL,
    quoted_at TIMESTAMP NOT NULL,
    PRIMARY KEY (case_id, line_key),
    FOREIGN KEY (case_id) REFERENCES mate_rfq_case(id)
);
CREATE INDEX idx_rfq_material_quote ON mate_rfq_supplier_quote (workspace_id, buyer_id, material_key, quoted_at);
