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
    db.exec(schema)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const schema = `
  BEGIN IMMEDIATE;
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
  COMMIT;
`
