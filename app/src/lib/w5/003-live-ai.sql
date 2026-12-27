-- W5 schema v3 (append-only): opt-in live DeepSeek material extraction.
-- v2 databases are upgraded in place by sqlite-candidate.mjs with foreign_keys
-- temporarily OFF. Archive rows keep every value and gain only NULL live
-- columns. LIVE_AI rows can never carry archive ids and archive rows can never
-- acquire live provenance.
DROP TRIGGER IF EXISTS w5_material_job_no_delete;

CREATE TABLE w5_material_job_v3 (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  source_attachment_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('ARCHIVE_REPLAY', 'LIVE_AI')),
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'PROCESSING', 'PARTIAL', 'READY', 'FAILED', 'ABANDONED')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  failure_code TEXT,
  archive_id TEXT,
  archive_version TEXT,
  notices_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(notices_json)),
  recognition_origin TEXT CHECK (recognition_origin IS NULL OR recognition_origin = 'LIVE_DEEPSEEK'),
  recognition_provider TEXT,
  recognition_model TEXT,
  recognition_uncertainty TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id),
  FOREIGN KEY (owner_id, source_attachment_id) REFERENCES w5_material_image(owner_id, id),
  CHECK (
    (recognition_origin IS NULL AND recognition_provider IS NULL AND recognition_model IS NULL AND recognition_uncertainty IS NULL)
    OR (mode = 'LIVE_AI' AND recognition_origin = 'LIVE_DEEPSEEK' AND recognition_provider IS NOT NULL AND recognition_model IS NOT NULL AND recognition_uncertainty IS NOT NULL)
  ),
  CHECK (mode <> 'LIVE_AI' OR (archive_id IS NULL AND archive_version IS NULL))
) STRICT;

INSERT INTO w5_material_job_v3
  (owner_id, id, source_attachment_id, mode, status, revision, failure_code, archive_id, archive_version, notices_json, created_at, updated_at)
  SELECT owner_id, id, source_attachment_id, mode, status, revision, failure_code, archive_id, archive_version, notices_json, created_at, updated_at
  FROM w5_material_job;
DROP TABLE w5_material_job;
ALTER TABLE w5_material_job_v3 RENAME TO w5_material_job;

CREATE TRIGGER w5_material_job_no_delete
BEFORE DELETE ON w5_material_job
BEGIN SELECT RAISE(ABORT, 'immutable W5 material job history'); END;

CREATE TRIGGER w5_material_job_mode_immutable
BEFORE UPDATE OF mode ON w5_material_job
FOR EACH ROW WHEN NEW.mode IS NOT OLD.mode
BEGIN SELECT RAISE(ABORT, 'immutable W5 material job mode'); END;

CREATE TRIGGER w5_material_job_provenance_guard
BEFORE UPDATE OF recognition_origin, recognition_provider, recognition_model, recognition_uncertainty ON w5_material_job
FOR EACH ROW WHEN OLD.recognition_origin IS NOT NULL AND (
  NEW.recognition_origin IS NOT OLD.recognition_origin
  OR NEW.recognition_provider IS NOT OLD.recognition_provider
  OR NEW.recognition_model IS NOT OLD.recognition_model
  OR NEW.recognition_uncertainty IS NOT OLD.recognition_uncertainty)
BEGIN SELECT RAISE(ABORT, 'immutable W5 live provenance'); END;

-- Paid-call budget: one row per database, initialized once by the operator's
-- worker. spent_micros only increases (reservations are never refunded).
CREATE TABLE w5_live_budget (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  limit_micros INTEGER NOT NULL CHECK (limit_micros > 0),
  spent_micros INTEGER NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  updated_at INTEGER NOT NULL,
  CHECK (spent_micros <= limit_micros)
) STRICT;

CREATE TRIGGER w5_live_budget_no_delete
BEFORE DELETE ON w5_live_budget
BEGIN SELECT RAISE(ABORT, 'immutable W5 live budget'); END;

CREATE TABLE w5_live_spend (
  id TEXT NOT NULL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  attempt TEXT NOT NULL UNIQUE,
  authorization_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'SETTLED', 'UNRECONCILED')),
  reserved_micros INTEGER NOT NULL CHECK (reserved_micros > 0),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  usage_input INTEGER,
  usage_output INTEGER,
  usage_total INTEGER,
  response_sha256 TEXT,
  failure TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  FOREIGN KEY (owner_id, job_id) REFERENCES w5_material_job(owner_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX w5_live_spend_owner_job_idx ON w5_live_spend(owner_id, job_id);

CREATE TRIGGER w5_live_spend_no_delete
BEFORE DELETE ON w5_live_spend
BEGIN SELECT RAISE(ABORT, 'immutable W5 live spend history'); END;
