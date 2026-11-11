-- ReturnPick 서버 저장소 (MySQL 5.7+ / MariaDB 10.3+)
-- 한 번만 실행합니다. 기존 테이블은 건드리지 않습니다.
SET NAMES utf8mb4;

-- 수집 회차별 기록. 상품 목록을 뺀 메타데이터(커버리지, 오류 등)를 보관합니다.
CREATE TABLE IF NOT EXISTS rp_runs (
  run_id        VARCHAR(100) NOT NULL PRIMARY KEY,
  source        VARCHAR(16)  NOT NULL,
  status        VARCHAR(32)  NOT NULL,
  complete      TINYINT(1)   NOT NULL DEFAULT 0,
  product_count INT          NOT NULL DEFAULT 0,
  started_at    DATETIME(3)  NULL,
  finished_at   DATETIME(3)  NULL,
  received_at   DATETIME(3)  NOT NULL,
  agent         VARCHAR(64)  NULL,
  meta          MEDIUMTEXT   NULL,
  KEY idx_runs_source (source, received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 상품 현재 상태. (source, product_key) 한 줄이며 수집할 때마다 갱신됩니다.
CREATE TABLE IF NOT EXISTS rp_products (
  source                  VARCHAR(16)  NOT NULL,
  product_key             VARCHAR(120) NOT NULL,
  product_id              VARCHAR(24)  NULL,
  item_id                 VARCHAR(24)  NULL,
  vendor_item_id          VARCHAR(24)  NULL,
  title                   VARCHAR(500) NOT NULL DEFAULT '',
  image_url               VARCHAR(1000) NULL,
  original_url            VARCHAR(1000) NULL,
  affiliate_url           VARCHAR(1000) NULL,
  listed_price            INT NULL,
  listed_original_price   INT NULL,
  listed_discount_percent INT NULL,
  used_lowest_price       INT NULL,
  displayed_offer_count   INT NULL,
  sold_out                TINYINT(1) NULL,
  sort_order              INT NOT NULL DEFAULT 0,
  active                  TINYINT(1) NOT NULL DEFAULT 1,
  first_observed_at       DATETIME(3) NULL,
  last_observed_at        DATETIME(3) NULL,
  last_run_id             VARCHAR(100) NULL,
  data                    MEDIUMTEXT NOT NULL,
  updated_at              DATETIME(3) NOT NULL,
  PRIMARY KEY (source, product_key),
  KEY idx_products_list (source, active, sort_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 서버(관리자/클라우드) → 집 PC 수집기 명령 대기열.
CREATE TABLE IF NOT EXISTS rp_commands (
  id         INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  command    VARCHAR(32) NOT NULL,
  source     VARCHAR(16) NULL,
  created_at DATETIME(3) NOT NULL,
  picked_at  DATETIME(3) NULL,
  done_at    DATETIME(3) NULL,
  result     TEXT NULL,
  KEY idx_commands_pending (done_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 수집기 생존 신호(1분마다).
CREATE TABLE IF NOT EXISTS rp_heartbeat (
  agent        VARCHAR(64) NOT NULL PRIMARY KEY,
  last_seen_at DATETIME(3) NOT NULL,
  state        TEXT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 수집기가 보낸 오류/알림 이벤트와 알림 중복 방지.
CREATE TABLE IF NOT EXISTS rp_events (
  id         INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  agent      VARCHAR(64) NULL,
  level      VARCHAR(16) NOT NULL,
  message    TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  KEY idx_events_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS rp_alerts (
  alert_key VARCHAR(80) NOT NULL PRIMARY KEY,
  sent_at   DATETIME(3) NOT NULL,
  resolved  TINYINT(1) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
