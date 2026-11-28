-- D1 schema. Apply with: wrangler d1 execute clipforge --remote --file=worker/schema.sql
CREATE TABLE IF NOT EXISTS uploads (
  id           TEXT PRIMARY KEY,
  key          TEXT NOT NULL,
  filename     TEXT NOT NULL,
  size         INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  ip_hash      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,   -- ms
  expires_at   INTEGER NOT NULL,   -- ms
  used_by      TEXT                -- job id, set once (single use)
);
CREATE INDEX IF NOT EXISTS uploads_expires ON uploads(expires_at);

CREATE TABLE IF NOT EXISTS jobs (
  id          TEXT PRIMARY KEY,
  status      TEXT NOT NULL,       -- queued | processing | done | failed
  progress    INTEGER NOT NULL DEFAULT 0,
  stage       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  source_type TEXT NOT NULL,       -- upload | url
  source_url  TEXT,                -- only for url sources; deleted with the job
  upload_id   TEXT,
  label       TEXT NOT NULL,
  out_name    TEXT NOT NULL,
  start_s     REAL NOT NULL,
  end_s       REAL NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 1,
  result_json TEXT,
  error_json  TEXT,
  ip_hash     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_expires ON jobs(expires_at);
CREATE INDEX IF NOT EXISTS jobs_active  ON jobs(status, updated_at);
CREATE INDEX IF NOT EXISTS jobs_ip      ON jobs(ip_hash, status);

CREATE TABLE IF NOT EXISTS rate (
  k   TEXT NOT NULL,
  w   INTEGER NOT NULL,
  n   INTEGER NOT NULL,
  exp INTEGER NOT NULL,            -- unix seconds when the window ends
  PRIMARY KEY (k, w)
);
CREATE INDEX IF NOT EXISTS rate_exp ON rate(exp);
