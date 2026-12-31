CREATE TABLE IF NOT EXISTS entries (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  director TEXT NOT NULL,
  crew TEXT,
  ask_key TEXT NOT NULL UNIQUE,
  record TEXT NOT NULL,
  unread INTEGER GENERATED ALWAYS AS (json_extract(record, '$.acknowledgedAt') IS NULL) VIRTUAL,
  open INTEGER GENERATED ALWAYS AS (unread AND json_extract(record, '$.askId') IS NULL) VIRTUAL
) STRICT;
CREATE TABLE IF NOT EXISTS host_notices (
  key TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS entries_unread ON entries (director, sequence) WHERE unread = 1;
CREATE TABLE IF NOT EXISTS snapshots (
  sender TEXT PRIMARY KEY,
  director TEXT NOT NULL,
  record TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS aliases (
  director TEXT NOT NULL,
  alias TEXT NOT NULL,
  PRIMARY KEY (director, alias)
) STRICT, WITHOUT ROWID;
