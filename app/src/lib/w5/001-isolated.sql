CREATE TABLE IF NOT EXISTS practice_document (
  collection TEXT NOT NULL CHECK (collection IN (
    'sets', 'setHeads', 'attempts', 'exports', 'grades', 'operations', 'exportInputs', 'references'
  )),
  owner_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (collection, owner_id, item_key)
) STRICT;

CREATE TRIGGER IF NOT EXISTS w5_immutable_document
BEFORE UPDATE ON practice_document
WHEN OLD.collection IN ('sets', 'operations', 'exportInputs')
BEGIN
  SELECT RAISE(ABORT, 'immutable W5 document');
END;

CREATE TRIGGER IF NOT EXISTS w5_submitted_attempt
BEFORE UPDATE ON practice_document
WHEN OLD.collection = 'attempts' AND json_extract(OLD.payload, '$.status') = 'SUBMITTED'
BEGIN
  SELECT RAISE(ABORT, 'submitted W5 attempt is immutable');
END;

CREATE TABLE IF NOT EXISTS practice_pdf (
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  content BLOB NOT NULL CHECK (length(content) BETWEEN 5 AND 20971520),
  PRIMARY KEY (owner_id, job_id)
) STRICT;

CREATE TABLE IF NOT EXISTS practice_export_lease (
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, job_id)
) STRICT;
