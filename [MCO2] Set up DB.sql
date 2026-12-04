-- Node 1 = transactions_sakila  (all payments)
-- Node 2 = transactions_sakila2 (customer_id <= @cust_cutoff)
-- Node 3 = transactions_sakila3 (customer_id >  @cust_cutoff)
-- Fragmentation: horizontal, by customer_id range. A customer's payments always
-- live on one branch node, and new payments follow their customer, so inserts
-- spread across both branches. customer_id is never edited after creation, so a
-- row never has to move between nodes.
-- Nodes 2 and 3 are filled FROM Node 1, so Node 2 + Node 3 always equals Node 1.
-- Requires the original sakila database to be installed.
-- Re-running this script is destructive: payments and transaction logs are dropped and reloaded.

-- ==================== SPLIT RULE ====================
-- 485 is the median customer_id (about 50.1% / 49.9% split on 101,044 rows).
SET @cust_cutoff = 485;

CREATE DATABASE IF NOT EXISTS transactions_sakila;
CREATE DATABASE IF NOT EXISTS transactions_sakila2;
CREATE DATABASE IF NOT EXISTS transactions_sakila3;

-- ==================== NODE 1 ====================
USE transactions_sakila;

DROP TABLE IF EXISTS payments;
CREATE TABLE payments (
    payment_id   INT           NOT NULL AUTO_INCREMENT,
    customer_id  INT           NOT NULL,
    amount       DECIMAL(5,2)  NOT NULL,
    payment_date DATETIME      NOT NULL,
    staff_id     INT           NOT NULL,
    PRIMARY KEY (payment_id),
    KEY idx_customer (customer_id)
) ENGINE = InnoDB;

DROP TABLE IF EXISTS trans_logs;
CREATE TABLE trans_logs (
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

INSERT INTO transactions_sakila.payments (payment_id, customer_id, amount, payment_date, staff_id)
SELECT payment_id, customer_id, amount, payment_date, staff_id
FROM sakila.payment;

-- ==================== NODE 2 ====================
USE transactions_sakila2;

DROP TABLE IF EXISTS payments;
CREATE TABLE payments (
    payment_id   INT           NOT NULL AUTO_INCREMENT,
    customer_id  INT           NOT NULL,
    amount       DECIMAL(5,2)  NOT NULL,
    payment_date DATETIME      NOT NULL,
    staff_id     INT           NOT NULL,
    PRIMARY KEY (payment_id),
    KEY idx_customer (customer_id)
) ENGINE = InnoDB;

DROP TABLE IF EXISTS trans_logs;
CREATE TABLE trans_logs (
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

INSERT INTO transactions_sakila2.payments (payment_id, customer_id, amount, payment_date, staff_id)
SELECT payment_id, customer_id, amount, payment_date, staff_id
FROM transactions_sakila.payments
WHERE customer_id <= @cust_cutoff;

-- ==================== NODE 3 ====================
USE transactions_sakila3;

DROP TABLE IF EXISTS payments;
CREATE TABLE payments (
    payment_id   INT           NOT NULL AUTO_INCREMENT,
    customer_id  INT           NOT NULL,
    amount       DECIMAL(5,2)  NOT NULL,
    payment_date DATETIME      NOT NULL,
    staff_id     INT           NOT NULL,
    PRIMARY KEY (payment_id),
    KEY idx_customer (customer_id)
) ENGINE = InnoDB;

DROP TABLE IF EXISTS trans_logs;
CREATE TABLE trans_logs (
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

INSERT INTO transactions_sakila3.payments (payment_id, customer_id, amount, payment_date, staff_id)
SELECT payment_id, customer_id, amount, payment_date, staff_id
FROM transactions_sakila.payments
WHERE customer_id > @cust_cutoff;

-- ==================== CHECK ====================
-- node2_plus_node3 should equal node1_count, and overlap should be 0.
SELECT
    (SELECT COUNT(*) FROM transactions_sakila.payments)  AS node1_count,
    (SELECT COUNT(*) FROM transactions_sakila2.payments) AS node2_count,
    (SELECT COUNT(*) FROM transactions_sakila3.payments) AS node3_count,
    (SELECT COUNT(*) FROM transactions_sakila2.payments) +
    (SELECT COUNT(*) FROM transactions_sakila3.payments) AS node2_plus_node3,
    (SELECT COUNT(*) FROM transactions_sakila2.payments a
       JOIN transactions_sakila3.payments b ON a.payment_id = b.payment_id) AS overlap;

-- ==================== TRANSACTION LOG CHECK ====================
-- Each node has its own trans_logs table for local writes and recovery replay.
SELECT 'NODE 1' AS node_name, COUNT(*) AS log_table_rows FROM transactions_sakila.trans_logs
UNION ALL
SELECT 'NODE 2', COUNT(*) FROM transactions_sakila2.trans_logs
UNION ALL
SELECT 'NODE 3', COUNT(*) FROM transactions_sakila3.trans_logs;