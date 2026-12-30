import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

export type RelayDatabase = Database.Database

export const DEFAULT_LEGACY_TASK_ID = 'tsk_default_legacy'

export function openDatabase(path: string): RelayDatabase {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path)
  try {
    db.pragma('busy_timeout = 5000')
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    let version = db.pragma('user_version', { simple: true }) as number
    if (version > 4) throw new Error('Unsupported database version ' + version)
    if (version < 2) {
      db.transaction(() => {
        db.exec(schema)
        db.exec(fileVersions)
        db.pragma('user_version = 2')
      }).immediate()
      version = 2
    }
    if (version === 2) {
      db.transaction(() => migrateV3(db)).immediate()
      version = 3
    }
    if (version === 3) db.transaction(() => migrateV4(db)).immediate()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function migrationCollisionError(db: RelayDatabase): Error | undefined {
  const duplicateUsernames = db.prepare(`
    SELECT lower(username) AS normalized, group_concat(id, ',') AS userIds
    FROM users
    GROUP BY lower(username)
    HAVING count(*) > 1
  `).all() as Array<{ normalized: string; userIds: string }>
  const duplicateEmails = db.prepare(`
    SELECT lower(trim(email)) AS normalized, group_concat(id, ',') AS userIds
    FROM users
    WHERE email IS NOT NULL AND trim(email) <> ''
    GROUP BY lower(trim(email))
    HAVING count(*) > 1
  `).all() as Array<{ normalized: string; userIds: string }>
  const crossNamespace = db.prepare(`
    SELECT lower(trim(u1.email)) AS normalized, u1.id AS emailUserId, u2.id AS usernameUserId
    FROM users u1
    JOIN users u2 ON lower(trim(u1.email)) = lower(u2.username)
    WHERE u1.email IS NOT NULL AND trim(u1.email) <> ''
    ORDER BY normalized, emailUserId, usernameUserId
  `).all() as Array<{ normalized: string; emailUserId: string; usernameUserId: string }>
  if (duplicateUsernames.length === 0 && duplicateEmails.length === 0 && crossNamespace.length === 0) return undefined
  const details = [
    duplicateUsernames.length > 0 ? `Duplicate usernames: ${JSON.stringify(duplicateUsernames)}` : '',
    duplicateEmails.length > 0 ? `Duplicate emails: ${JSON.stringify(duplicateEmails)}` : '',
    crossNamespace.length > 0 ? `Username/email collisions: ${JSON.stringify(crossNamespace)}` : '',
  ].filter(Boolean).join('; ')
  return new Error('Cannot migrate database to v3: ' + details)
}

function migrateV4(db: RelayDatabase) {
  db.exec(`ALTER TABLE api_tokens
  ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'
  CHECK (scope IN ('full', 'cli_draft'));

ALTER TABLE node_files
  ADD COLUMN draft_only INTEGER NOT NULL DEFAULT 0
  CHECK (draft_only IN (0, 1));

-- 2) Private drafts (existing-thread append, owner-only, 24h TTL)
CREATE TABLE IF NOT EXISTS private_drafts (
  id TEXT PRIMARY KEY,                              -- drf_<uuid>
  thread_id TEXT NOT NULL REFERENCES threads(id),
  owner_id TEXT NOT NULL REFERENCES users(id),
  base_latest_handoff_seq INTEGER NOT NULL CHECK (base_latest_handoff_seq >= 0),
  payload_json TEXT NOT NULL,                       -- validated draft packet + optional mentions/requestTargets/replaces
  staged_file_id TEXT REFERENCES node_files(id),    -- optional single draft_only=1 staged file (P0)
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,                                 -- non-null once published via appendNode
  published_node_id TEXT REFERENCES thread_nodes(id)
);
CREATE INDEX IF NOT EXISTS private_drafts_by_owner
  ON private_drafts(owner_id, consumed_at, expires_at);
CREATE INDEX IF NOT EXISTS private_drafts_by_expiry
  ON private_drafts(expires_at) WHERE consumed_at IS NULL;

-- 3) Flat per-recipient request targets (no parent thread_requests table)
CREATE TABLE IF NOT EXISTS request_targets (
  id TEXT PRIMARY KEY,                              -- rqt_<uuid>
  thread_id TEXT NOT NULL REFERENCES threads(id),
  node_seq INTEGER NOT NULL CHECK (node_seq > 0),
  ask_index INTEGER NOT NULL CHECK (ask_index >= 0),
  requester_id TEXT NOT NULL REFERENCES users(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  prompt_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'responded', 'withdrawn')),
  reply_node_seq INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (thread_id, node_seq, ask_index, user_id),
  FOREIGN KEY (thread_id, node_seq) REFERENCES thread_nodes(thread_id, seq),
  FOREIGN KEY (thread_id, reply_node_seq) REFERENCES thread_nodes(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS request_targets_by_user
  ON request_targets(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS request_targets_by_requester
  ON request_targets(requester_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS request_targets_by_thread_node
  ON request_targets(thread_id, node_seq, ask_index);
`)
  if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('Foreign key violation after migration')
  db.pragma('user_version = 4')
}

function migrateV3(db: RelayDatabase): void {
  const collision = migrationCollisionError(db)
  if (collision) throw collision

  db.exec(`
    ALTER TABLE users ADD COLUMN password_hash TEXT;
    ALTER TABLE users ADD COLUMN system_role TEXT NOT NULL DEFAULT 'user'
      CHECK (system_role IN ('user', 'system_admin'));
    ALTER TABLE users ADD COLUMN disabled_at TEXT;
    ALTER TABLE threads ADD COLUMN discussion_mode TEXT NOT NULL DEFAULT 'private'
      CHECK (discussion_mode IN ('open', 'private'));
    ALTER TABLE threads ADD COLUMN membership_revision INTEGER NOT NULL DEFAULT 1
      CHECK (membership_revision >= 1);
    ALTER TABLE threads ADD COLUMN mount_revision INTEGER NOT NULL DEFAULT 1
      CHECK (mount_revision >= 1);

    CREATE TABLE idempotency_keys_v3 (
      protocol TEXT NOT NULL CHECK (protocol IN ('v1', 'v2')),
      key TEXT NOT NULL,
      scope TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (protocol, key)
    );
    INSERT INTO idempotency_keys_v3
      (protocol, key, scope, actor_id, request_hash, status, http_status, response_json, created_at, updated_at)
    SELECT 'v1', key, scope, actor_id, request_hash, status, http_status, response_json, created_at, updated_at
    FROM idempotency_keys;
    DROP TABLE idempotency_keys;
    ALTER TABLE idempotency_keys_v3 RENAME TO idempotency_keys;

    CREATE UNIQUE INDEX IF NOT EXISTS users_username_nocase ON users(lower(username));

    CREATE TABLE IF NOT EXISTS user_contacts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      contact_type TEXT NOT NULL CHECK (contact_type IN ('email', 'phone')),
      normalized_value TEXT NOT NULL,
      raw_value TEXT NOT NULL,
      verified_at TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS user_contacts_active_unique
      ON user_contacts(contact_type, normalized_value) WHERE revoked_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS user_contacts_one_active_per_user
      ON user_contacts(user_id, contact_type) WHERE revoked_at IS NULL;

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      parent_task_id TEXT REFERENCES tasks(id),
      title TEXT NOT NULL,
      description TEXT,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (parent_task_id IS NULL OR parent_task_id <> id)
    );
    CREATE INDEX IF NOT EXISTS tasks_by_parent ON tasks(parent_task_id, created_at, id);

    CREATE TABLE IF NOT EXISTS task_members (
      task_id TEXT NOT NULL REFERENCES tasks(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      joined_at TEXT NOT NULL,
      PRIMARY KEY (task_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS task_members_by_user ON task_members(user_id, task_id);

    CREATE TABLE IF NOT EXISTS thread_tasks (
      thread_id TEXT NOT NULL REFERENCES threads(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      attached_by TEXT NOT NULL REFERENCES users(id),
      attached_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS thread_tasks_by_task ON thread_tasks(task_id, thread_id);

    CREATE TABLE IF NOT EXISTS thread_read_state (
      thread_id TEXT NOT NULL REFERENCES threads(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
      source TEXT NOT NULL CHECK (source IN ('thread_member', 'task_viewer', 'migration')),
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS read_state_by_user ON thread_read_state(user_id, thread_id);

    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL REFERENCES users(id),
      action TEXT NOT NULL,
      object_type TEXT NOT NULL,
      object_id TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_by_object ON audit_events(object_type, object_id, created_at DESC);
  `)

  db.prepare(`
    INSERT INTO user_contacts
      (id, user_id, contact_type, normalized_value, raw_value, verified_at, created_at)
    SELECT 'uc_' || lower(hex(randomblob(16))), id, 'email', lower(trim(email)), trim(email), created_at, created_at
    FROM users
    WHERE email IS NOT NULL AND trim(email) <> ''
  `).run()
  db.prepare(`
    UPDATE users
    SET email = lower(trim(email))
    WHERE email IS NOT NULL AND trim(email) <> ''
  `).run()

  db.exec(`
    INSERT INTO thread_read_state (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at)
    SELECT thread_id, user_id, last_read_seq, 'migration', joined_at, joined_at
    FROM thread_members;
  `)

  const unmounted = db.prepare(`
    SELECT 1 FROM threads t
    WHERE NOT EXISTS (SELECT 1 FROM thread_tasks tt WHERE tt.thread_id = t.id)
    LIMIT 1
  `).get()
  if (unmounted) {
    const fallback = db.prepare(`
      SELECT id FROM users
      ORDER BY (system_role = 'system_admin') DESC, created_at ASC, id ASC
      LIMIT 1
    `).pluck().get() as string | undefined
    if (!fallback) throw new Error('Cannot migrate database to v3: no fallback admin for unmounted threads')
    if (db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(DEFAULT_LEGACY_TASK_ID)) {
      throw new Error('Cannot migrate database to v3: reserved legacy task already exists')
    }
    const at = new Date().toISOString()
    db.prepare(`
      INSERT INTO tasks (id, parent_task_id, title, created_by, created_at, updated_at)
      VALUES (?, NULL, ?, ?, ?, ?)
    `).run(DEFAULT_LEGACY_TASK_ID, '未分类 / 默认任务', fallback, at, at)
    db.prepare(`
      INSERT INTO task_members (task_id, user_id, role, joined_at)
      VALUES (?, ?, 'admin', ?)
    `).run(DEFAULT_LEGACY_TASK_ID, fallback, at)
    db.prepare(`
      INSERT INTO thread_tasks (thread_id, task_id, attached_by, attached_at)
      SELECT t.id, ?, ?, ? FROM threads t
      WHERE NOT EXISTS (SELECT 1 FROM thread_tasks tt WHERE tt.thread_id = t.id)
    `).run(DEFAULT_LEGACY_TASK_ID, fallback, at)
  }

  const foreignKeyErrors = db.prepare('PRAGMA foreign_key_check').all()
  if (foreignKeyErrors.length > 0) {
    throw new Error('Cannot migrate database to v3: foreign key check failed')
  }
  const unmountedAfter = db.prepare(`
    SELECT t.id FROM threads t
    WHERE NOT EXISTS (SELECT 1 FROM thread_tasks tt WHERE tt.thread_id = t.id)
    LIMIT 1
  `).get() as { id: string } | undefined
  if (unmountedAfter) throw new Error('Cannot migrate database to v3: thread has no task mount ' + unmountedAfter.id)
  const invalidValues = db.prepare(`
    SELECT
      (SELECT count(*) FROM users WHERE system_role NOT IN ('user', 'system_admin')) AS invalidRoles,
      (SELECT count(*) FROM threads WHERE discussion_mode NOT IN ('open', 'private')) AS invalidModes,
      (SELECT count(*) FROM threads WHERE membership_revision < 1) AS invalidMembershipRevisions,
      (SELECT count(*) FROM threads WHERE mount_revision < 1) AS invalidMountRevisions
  `).get() as {
    invalidRoles: number
    invalidModes: number
    invalidMembershipRevisions: number
    invalidMountRevisions: number
  }
  if (invalidValues.invalidRoles || invalidValues.invalidModes || invalidValues.invalidMembershipRevisions || invalidValues.invalidMountRevisions) {
    throw new Error('Cannot migrate database to v3: column invariant check failed ' + JSON.stringify(invalidValues))
  }
  db.pragma('user_version = 3')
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
