CREATE TABLE IF NOT EXISTS w5_material_image (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  content BLOB NOT NULL CHECK (length(content) = byte_size),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_material_image_no_update
BEFORE UPDATE ON w5_material_image
BEGIN SELECT RAISE(ABORT, 'immutable W5 material image'); END;
CREATE TRIGGER IF NOT EXISTS w5_material_image_no_delete
BEFORE DELETE ON w5_material_image
BEGIN SELECT RAISE(ABORT, 'immutable W5 material image'); END;

CREATE TABLE IF NOT EXISTS w5_material_operation (
  owner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status INTEGER NOT NULL,
  reply_json TEXT NOT NULL CHECK (json_valid(reply_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, idempotency_key)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_material_operation_no_update
BEFORE UPDATE ON w5_material_operation
BEGIN SELECT RAISE(ABORT, 'immutable W5 material operation'); END;
CREATE TRIGGER IF NOT EXISTS w5_material_operation_no_delete
BEFORE DELETE ON w5_material_operation
BEGIN SELECT RAISE(ABORT, 'immutable W5 material operation'); END;

CREATE TABLE IF NOT EXISTS w5_material_job (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  source_attachment_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('ARCHIVE_REPLAY')),
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'PROCESSING', 'PARTIAL', 'READY', 'FAILED', 'ABANDONED')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  failure_code TEXT,
  archive_id TEXT,
  archive_version TEXT,
  notices_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(notices_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id),
  FOREIGN KEY (owner_id, source_attachment_id) REFERENCES w5_material_image(owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_material_job_no_delete
BEFORE DELETE ON w5_material_job
BEGIN SELECT RAISE(ABORT, 'immutable W5 material job history'); END;

CREATE TABLE IF NOT EXISTS w5_material_attempt (
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'SUCCEEDED', 'FAILED', 'LEASE_EXPIRED')),
  lease_token TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL,
  finished_at INTEGER,
  failure_code TEXT,
  PRIMARY KEY (owner_id, job_id, attempt_no),
  FOREIGN KEY (owner_id, job_id) REFERENCES w5_material_job(owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_material_attempt_no_delete
BEFORE DELETE ON w5_material_attempt
BEGIN SELECT RAISE(ABORT, 'immutable W5 material attempt history'); END;

CREATE TABLE IF NOT EXISTS w5_material_question (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, job_id, source_key),
  FOREIGN KEY (owner_id, job_id) REFERENCES w5_material_job(owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_material_question_no_delete
BEFORE DELETE ON w5_material_question
BEGIN SELECT RAISE(ABORT, 'immutable W5 material question identity'); END;

CREATE TABLE IF NOT EXISTS w5_material_question_version (
  owner_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('EXTRACTION', 'CORRECTION', 'SUPPLEMENT')),
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, question_id, revision),
  FOREIGN KEY (owner_id, question_id) REFERENCES w5_material_question(owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_material_version_no_update
BEFORE UPDATE ON w5_material_question_version
BEGIN SELECT RAISE(ABORT, 'immutable W5 material question revision'); END;
CREATE TRIGGER IF NOT EXISTS w5_material_version_no_delete
BEFORE DELETE ON w5_material_question_version
BEGIN SELECT RAISE(ABORT, 'immutable W5 material question revision'); END;

CREATE TABLE IF NOT EXISTS w5_formal_set (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_formal_set_no_delete
BEFORE DELETE ON w5_formal_set
BEGIN SELECT RAISE(ABORT, 'immutable W5 formal set history'); END;

CREATE TABLE IF NOT EXISTS w5_formal_set_version (
  owner_id TEXT NOT NULL,
  set_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  title TEXT NOT NULL,
  source_job_id TEXT NOT NULL,
  source_job_revision INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, set_id, revision),
  FOREIGN KEY (owner_id, set_id) REFERENCES w5_formal_set(owner_id, id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_formal_version_no_update
BEFORE UPDATE ON w5_formal_set_version
BEGIN SELECT RAISE(ABORT, 'immutable W5 formal set revision'); END;
CREATE TRIGGER IF NOT EXISTS w5_formal_version_no_delete
BEFORE DELETE ON w5_formal_set_version
BEGIN SELECT RAISE(ABORT, 'immutable W5 formal set revision'); END;
