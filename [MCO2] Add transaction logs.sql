-- Add transaction/recovery logging to an existing three-node installation.
-- This migration is non-destructive and safe to run more than once.

CREATE DATABASE IF NOT EXISTS transactions_sakila;
CREATE DATABASE IF NOT EXISTS transactions_sakila2;
CREATE DATABASE IF NOT EXISTS transactions_sakila3;


CREATE TABLE IF NOT EXISTS transactions_sakila.trans_logs (
    log_id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    affected_payment   INT NOT NULL,
    operation          ENUM('INSERT', 'UPDATE', 'DELETE') NOT NULL,
    old_data           JSON NOT NULL,
    new_data           JSON NOT NULL,
    time_of_trans      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    replication_status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    primary_down_at    DATETIME(3) NULL,
    source_node_id     TINYINT UNSIGNED NULL,
    source_log_id      BIGINT UNSIGNED NULL,
    PRIMARY KEY (log_id),
    UNIQUE KEY uq_trans_logs_recovery_source (source_node_id, source_log_id),
    KEY idx_trans_logs_pending (replication_status, operation, log_id),
    KEY idx_trans_logs_outage (primary_down_at, replication_status, log_id)
) ENGINE = InnoDB;

CREATE TABLE IF NOT EXISTS transactions_sakila2.trans_logs LIKE transactions_sakila.trans_logs;
CREATE TABLE IF NOT EXISTS transactions_sakila3.trans_logs LIKE transactions_sakila.trans_logs;
