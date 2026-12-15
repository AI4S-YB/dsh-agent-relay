import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

export type RelayDatabase = Database.Database

export function openDatabase(path: string): RelayDatabase {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path)
  try {
    db.pragma('busy_timeout = 5000')
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    db.transaction(() => {
      const version = db.pragma('user_version', { simple: true }) as number
      if (version > 2) throw new Error('Unsupported database version ' + version)
      if (version < 2) {
        db.exec(schema)
        db.exec(fileVersions)
        db.pragma('user_version = 2')
      }
    }).immediate()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const schema = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    external_sub TEXT UNIQUE,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    email TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    last_used_at TEXT,
    expires_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS web_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'archived')),
    latest_seq INTEGER NOT NULL DEFAULT 0 CHECK (latest_seq >= 0),
    live_state_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_members (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
    joined_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS thread_nodes (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    seq INTEGER NOT NULL CHECK (seq > 0),
    kind TEXT NOT NULL CHECK (kind IN ('handoff', 'note')),
    author_id TEXT NOT NULL REFERENCES users(id),
    reply_to_seq INTEGER,
    mentions_json TEXT NOT NULL,
    body_text TEXT NOT NULL,
    packet_json TEXT,
    created_at TEXT NOT NULL,
    CHECK ((kind = 'handoff') = (packet_json IS NOT NULL)),
    UNIQUE (thread_id, seq),
    UNIQUE (thread_id, id),
    FOREIGN KEY (thread_id, reply_to_seq) REFERENCES thread_nodes(thread_id, seq)
  );
  CREATE TABLE IF NOT EXISTS node_files (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    node_id TEXT,
    filename TEXT NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,
    mime_type TEXT,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    uploaded_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    FOREIGN KEY (thread_id, node_id) REFERENCES thread_nodes(thread_id, id)
  );
  CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    http_status INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS members_by_user ON thread_members(user_id, thread_id);
  CREATE INDEX IF NOT EXISTS files_by_thread_node ON node_files(thread_id, node_id);
  CREATE INDEX IF NOT EXISTS tokens_by_user ON api_tokens(user_id, created_at);
`

const fileVersions = `
  ALTER TABLE node_files ADD COLUMN artifact_id TEXT;
  ALTER TABLE node_files ADD COLUMN version_no INTEGER CHECK (version_no IS NULL OR version_no > 0);
  ALTER TABLE node_files ADD COLUMN replaces_file_id TEXT;
  ALTER TABLE node_files ADD COLUMN note TEXT;
  ALTER TABLE node_files ADD COLUMN meta_json TEXT;
  ALTER TABLE node_files ADD COLUMN expires_at TEXT;
  ALTER TABLE node_files ADD COLUMN gc_claimed_at TEXT;
  UPDATE node_files SET artifact_id = id, version_no = 1 WHERE node_id IS NOT NULL;
  UPDATE node_files SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+24 hours') WHERE node_id IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS files_unique_series_version ON node_files(thread_id, artifact_id, version_no) WHERE node_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS files_staged_expiry ON node_files(expires_at) WHERE node_id IS NULL;
  CREATE INDEX IF NOT EXISTS files_by_thread_artifact ON node_files(thread_id, artifact_id, version_no DESC) WHERE node_id IS NOT NULL;
  CREATE TABLE expired_stages (file_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, uploaded_by TEXT NOT NULL);

  -- The old filename reducer could hide independent handoffs with the same name.
  UPDATE threads SET live_state_json = json_set(live_state_json, '$.latestFiles', json((
    SELECT json_group_array(json_object('fileId', f.id, 'filename', f.filename, 'nodeSeq', n.seq,
      'sha256', f.sha256, 'sizeBytes', f.size_bytes) ORDER BY n.seq, f.created_at, f.id)
    FROM node_files f JOIN thread_nodes n ON f.node_id = n.id
    WHERE f.thread_id = threads.id AND n.kind = 'handoff'
  ))) WHERE EXISTS (SELECT 1 FROM node_files WHERE thread_id = threads.id AND node_id IS NOT NULL);
`
