import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase } from '../src/database.js'
import { idempotentProtocol } from '../src/idempotency.js'
import {
  ancestorsOf, authorizeThread, canViewTask, checkAntichain, effectiveTaskRole, redactThreadTasks,
  subtreeTaskIds, taskDepth, visibleTaskIds,
} from '../src/authz.js'
import { AUDIT_ACTIONS, writeAuditEvent } from '../src/audit.js'
import {
  LoginRateLimiter, ScryptSemaphore, checkOriginCsrf, extractClientIp, hashPassword, normalizeEmail,
  normalizeIdentifier, normalizeUsername, selfCheckScrypt, verifyDummyPassword, verifyPassword,
} from '../src/security.js'

async function tempDb(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-relay-v3-'))
  const path = join(dir, 'relay.sqlite')
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

function createV2Database(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, external_sub TEXT UNIQUE, username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL, email TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'archived')),
      latest_seq INTEGER NOT NULL DEFAULT 0 CHECK (latest_seq >= 0), live_state_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE thread_members (
      thread_id TEXT NOT NULL REFERENCES threads(id), user_id TEXT NOT NULL REFERENCES users(id),
      role TEXT NOT NULL CHECK (role IN ('owner', 'member')), last_read_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL, PRIMARY KEY (thread_id, user_id)
    );
    CREATE TABLE idempotency_keys (
      key TEXT PRIMARY KEY, scope TEXT NOT NULL, actor_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      status TEXT NOT NULL, http_status INTEGER NOT NULL, response_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE api_tokens (id TEXT PRIMARY KEY);
    CREATE TABLE node_files (id TEXT PRIMARY KEY);
    CREATE TABLE thread_nodes (id TEXT PRIMARY KEY, thread_id TEXT, seq INTEGER, UNIQUE(thread_id, seq));
    PRAGMA user_version = 2;
  `)
  return db
}

function seedUser(db: Database.Database, id: string, username: string, email: string | null = null): void {
  db.prepare(`INSERT INTO users (id, username, display_name, email, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(id, username, username, email, '2024-01-01T00:00:00.000Z')
}

test('v2 to v3 migration is sequential, backfills contacts/read state, and mounts legacy threads', async () => {
  const { path, cleanup } = await tempDb()
  try {
    const legacy = createV2Database(path)
    seedUser(legacy, 'u1', 'Admin', '  Admin@Example.COM ')
    legacy.exec(`
      INSERT INTO threads (id, title, created_by, status, live_state_json, created_at, updated_at)
      VALUES ('th1', 'Thread', 'u1', 'open', '{}', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z');
      INSERT INTO thread_members (thread_id, user_id, role, last_read_seq, joined_at)
      VALUES ('th1', 'u1', 'owner', 4, '2024-01-02T00:00:00.000Z');
    `)
    legacy.close()
    const db = openDatabase(path)
    assert.equal(db.pragma('user_version', { simple: true }), 4)
    assert.deepEqual(db.prepare('SELECT email FROM users WHERE id = ?').get('u1'), { email: 'admin@example.com' })
    assert.deepEqual(db.prepare(`SELECT contact_type, normalized_value, raw_value, verified_at FROM user_contacts`).get(), {
      contact_type: 'email', normalized_value: 'admin@example.com', raw_value: 'Admin@Example.COM', verified_at: '2024-01-01T00:00:00.000Z',
    })
    assert.deepEqual(db.prepare('SELECT last_read_seq, source FROM thread_read_state').get(), { last_read_seq: 4, source: 'migration' })
    assert.deepEqual(db.prepare('SELECT task_id, attached_by FROM thread_tasks').get(), { task_id: 'tsk_default_legacy', attached_by: 'u1' })
    assert.deepEqual(db.prepare('SELECT role FROM task_members').get(), { role: 'admin' })
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM thread_members').pluck().get(), 1)
    assert.equal(db.prepare<[], { discussion_mode: string }>('SELECT discussion_mode, membership_revision, mount_revision FROM threads').get()?.discussion_mode, 'private')
    assert.equal(db.prepare("SELECT COUNT(*) FROM pragma_foreign_key_check").pluck().get(), 0)
    db.close()
  } finally {
    await cleanup()
  }
})

test('v3 migration rejects identifier collisions before mutation and leaves version 2', async () => {
  const { path, cleanup } = await tempDb()
  try {
    const legacy = createV2Database(path)
    seedUser(legacy, 'u1', 'Alice', 'one@example.com')
    seedUser(legacy, 'u2', 'alice', 'two@example.com')
    legacy.close()
    assert.throws(() => openDatabase(path), error => {
      assert.match((error as Error).message, /Duplicate usernames/)
      assert.match((error as Error).message, /u1/)
      assert.match((error as Error).message, /alice/)
      return true
    })
    const check = new Database(path)
    assert.equal(check.pragma('user_version', { simple: true }), 2)
    assert.equal(check.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'password_hash'").get(), undefined)
    check.close()
  } finally {
    await cleanup()
  }
})

test('v3 migration rejects duplicate normalized emails and cross-namespace collisions', async () => {
  for (const scenario of ['duplicate email', 'cross namespace'] as const) {
    const { path, cleanup } = await tempDb()
    try {
      const legacy = createV2Database(path)
      if (scenario === 'duplicate email') {
        seedUser(legacy, 'u1', 'one', 'Same@Example.COM')
        seedUser(legacy, 'u2', 'two', ' same@example.com ')
      } else {
        seedUser(legacy, 'u1', 'one', 'Target@Example.COM')
        seedUser(legacy, 'u2', 'target@example.com', null)
      }
      legacy.close()
      assert.throws(() => openDatabase(path), error => {
        assert.match((error as Error).message, scenario === 'duplicate email' ? /Duplicate emails/ : /Username\/email collisions/)
        return true
      })
      const check = new Database(path)
      assert.equal(check.pragma('user_version', { simple: true }), 2)
      check.close()
    } finally {
      await cleanup()
    }
  }
})

test('openDatabase rejects unsupported versions before schema changes', async () => {
  const { path, cleanup } = await tempDb()
  try {
    const db = new Database(path)
    db.pragma('user_version = 5')
    db.close()
    assert.throws(() => openDatabase(path), /Unsupported database version 5/)
    const check = new Database(path)
    assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").get(), undefined)
    check.close()
  } finally {
    await cleanup()
  }
})

test('protocol-scoped idempotency isolates literal cross-version keys', () => {
  const db = openDatabase(':memory:')
  const first = idempotentProtocol(db, 'v1', 'v2:foo', 'scope', 'u1', { value: 1 }, 201, () => ({ version: 'v1' }))
  const second = idempotentProtocol(db, 'v2', 'v2:foo', 'scope', 'u1', { value: 2 }, 201, () => ({ version: 'v2' }))
  const replay = idempotentProtocol(db, 'v1', 'v2:foo', 'scope', 'u1', { value: 1 }, 201, () => ({ version: 'wrong' }))
  assert.deepEqual(first.body, { version: 'v1' })
  assert.deepEqual(second.body, { version: 'v2' })
  assert.equal(replay.replayed, true)
  assert.equal(db.prepare('SELECT COUNT(*) FROM idempotency_keys').pluck().get(), 2)
  db.close()
})

test('authz recursive CTEs are cycle-safe and redact hidden task paths', () => {
  const db = openDatabase(':memory:')
  seedUser(db, 'owner', 'owner')
  seedUser(db, 'viewer', 'viewer')
  const now = '2024-01-01T00:00:00.000Z'
  db.exec(`
    INSERT INTO tasks (id, parent_task_id, title, created_by, created_at, updated_at) VALUES
      ('root', NULL, 'Root', 'owner', '${now}', '${now}'),
      ('child', 'root', 'Child', 'owner', '${now}', '${now}'),
      ('leaf', 'child', 'Leaf', 'owner', '${now}', '${now}');
    INSERT INTO task_members (task_id, user_id, role, joined_at) VALUES
      ('root', 'owner', 'admin', '${now}'), ('child', 'viewer', 'member', '${now}');
    INSERT INTO threads (id, title, created_by, status, live_state_json, created_at, updated_at)
      VALUES ('th', 'T', 'owner', 'open', '{}', '${now}', '${now}');
    INSERT INTO thread_members (thread_id, user_id, role, joined_at) VALUES ('th', 'owner', 'owner', '${now}');
    INSERT INTO thread_tasks (thread_id, task_id, attached_by, attached_at) VALUES ('th', 'leaf', 'owner', '${now}');
  `)
  db.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ?').run('leaf', 'root')
  const ancestors = ancestorsOf(db, 'root')
  assert.equal(ancestors[0].id, 'root')
  assert.ok(ancestors.length <= 65)
  assert.ok(subtreeTaskIds(db, 'root').includes('root'))
  db.prepare('UPDATE tasks SET parent_task_id = NULL WHERE id = ?').run('root')
  assert.ok(visibleTaskIds(db, 'viewer').has('child'))
  assert.equal(canViewTask(db, 'viewer', 'root'), false)
  assert.equal(effectiveTaskRole(db, 'owner', 'leaf'), 'admin')
  assert.equal(taskDepth(db, 'leaf'), 2)
  assert.throws(() => checkAntichain(db, ['root', 'leaf']), error => (error as { code?: string }).code === 'task_mount_antichain_conflict')
  assert.throws(() => checkAntichain(db, []), error => (error as { code?: string }).code === 'last_thread_mount')
  const ownerAuthz = authorizeThread(db, 'owner', 'th')
  assert.equal(ownerAuthz?.capabilities.canManageMounts, true)
  assert.equal(ownerAuthz?.capabilities.canChangeMode, true)
  const viewerAuthz = authorizeThread(db, 'viewer', 'th')
  assert.equal(viewerAuthz?.hasVisibleMount, true)
  assert.equal(viewerAuthz?.capabilities.canReply, false)
  const redacted = redactThreadTasks(db, 'viewer', 'th')
  assert.deepEqual(redacted.tasks[0].path.map(item => item.id), ['child', 'leaf'])
  assert.equal(redacted.hasHiddenTasks, true)
  db.close()
})

test('audit writer records every action and rejects sensitive metadata recursively', () => {
  const db = openDatabase(':memory:')
  seedUser(db, 'u1', 'user')
  assert.equal(AUDIT_ACTIONS.length, 23)
  const id = writeAuditEvent(db, {
    actorId: 'u1', action: 'user.updated', objectType: 'user', objectId: 'u1',
    metadata: { passwordUpdated: true, nested: [{ changed: true }] },
  })
  assert.match(id, /^aud_[0-9a-f-]{36}$/)
  assert.equal(db.prepare('SELECT COUNT(*) FROM audit_events').pluck().get(), 1)
  assert.throws(() => writeAuditEvent(db, {
    actorId: 'u1', action: 'user.updated', objectType: 'user', objectId: 'u1', metadata: { nested: { sessionToken: 'secret' } },
  }), /Sensitive audit metadata key/)
  db.close()
})

test('security primitives normalize identifiers, bound scrypt, rate limits, and enforce origin rules', async () => {
  assert.equal(normalizeUsername('  UsEr '), 'user')
  assert.equal(normalizeEmail('  A@Example.COM '), 'a@example.com')
  assert.equal(normalizeIdentifier('  ID '), 'id')
  const hash = await hashPassword('correct horse battery staple')
  assert.match(hash, /^scrypt\$16384\$8\$1\$/)
  assert.equal(await verifyPassword('correct horse battery staple', hash), true)
  assert.equal(await verifyPassword('wrong', hash), false)
  assert.equal(await verifyDummyPassword('wrong'), false)
  await selfCheckScrypt()

  let release!: () => void
  const semaphore = new ScryptSemaphore(1)
  const first = semaphore.run(() => new Promise<void>(resolve => { release = resolve }))
  await assert.rejects(semaphore.run(async () => undefined), error => (error as { code?: string }).code === 'rate_limited')
  release()
  await first

  const limiter = new LoginRateLimiter({ windowMs: 60_000, maxAttempts: 2, maxKeys: 2 })
  limiter.check('a')
  limiter.check('a')
  assert.throws(() => limiter.check('a'), error => (error as { code?: string }).code === 'rate_limited')
  limiter.check('b')
  limiter.check('c')
  assert.equal(limiter.size, 2)
  const disabled = new LoginRateLimiter({ windowMs: 0 })
  disabled.check('a')
  disabled.check('a')
  assert.equal(disabled.size, 0)

  assert.equal(extractClientIp({ xForwardedFor: '1.1.1.1, 2.2.2.2', socketAddress: '3.3.3.3' }, 0), '3.3.3.3')
  assert.equal(extractClientIp({ xForwardedFor: '1.1.1.1, 2.2.2.2', socketAddress: '3.3.3.3' }, 1), '2.2.2.2')
  assert.equal(extractClientIp({ xForwardedFor: '1.1.1.1, nope', socketAddress: '3.3.3.3' }, 1), '3.3.3.3')

  checkOriginCsrf({ method: 'POST', path: '/api/v2/tasks', requestUrl: 'http://relay.test/api/v2/tasks', trustProxyHops: 0, isProduction: false })
  assert.throws(() => checkOriginCsrf({ method: 'POST', path: '/auth/password/login', requestUrl: 'https://relay.test/auth/password/login', trustProxyHops: 0, isProduction: true }), /Origin check failed/)
  checkOriginCsrf({ method: 'POST', path: '/api/v2/tasks', origin: 'https://public.test', publicOrigin: 'https://public.test', requestUrl: 'https://relay.test/api/v2/tasks', trustProxyHops: 0, isProduction: true })
  assert.throws(() => checkOriginCsrf({ method: 'POST', path: '/api/v2/tasks', origin: 'https://evil.test', publicOrigin: 'https://public.test', requestUrl: 'https://relay.test/api/v2/tasks', trustProxyHops: 0, isProduction: true }), /Origin check failed/)
  checkOriginCsrf({ method: 'POST', path: '/api/v2/tasks', origin: 'https://public.test', authorization: 'Bearer token', requestUrl: 'https://relay.test/api/v2/tasks', trustProxyHops: 0, isProduction: true })
  checkOriginCsrf({ method: 'POST', path: '/api/v2/tasks', origin: 'https://public.test', host: 'public.test', forwardedProto: 'https', requestUrl: 'http://internal/api/v2/tasks', trustProxyHops: 1, isProduction: true })
})

test('v4 upgrades existing v3 tokens and files exactly once', async () => {
  const { path, cleanup } = await tempDb()
  try {
    const db = openDatabase(path)
    db.exec(`DROP TABLE private_drafts; DROP TABLE request_targets;
      ALTER TABLE api_tokens DROP COLUMN scope; ALTER TABLE node_files DROP COLUMN draft_only;
      PRAGMA user_version=3;
      INSERT INTO users(id,username,display_name,created_at) VALUES ('u','u','u','now');
      INSERT INTO api_tokens(id,user_id,name,token_hash,created_at) VALUES ('t','u','t','hash','now');
      INSERT INTO threads(id,title,created_by,status,live_state_json,created_at,updated_at) VALUES ('th','th','u','open','{}','now','now');
      INSERT INTO node_files(id,thread_id,filename,storage_key,sha256,size_bytes,uploaded_by,created_at)
        VALUES ('f','th','f','f','hash',1,'u','now');`)
    db.close()
    for (let i = 0; i < 2; i++) {
      const reopened = openDatabase(path)
      assert.equal(reopened.pragma('user_version', { simple: true }), 4)
      assert.deepEqual(reopened.pragma('foreign_key_check'), [])
      assert.equal(reopened.prepare('SELECT scope FROM api_tokens').pluck().get(), 'full')
      assert.equal(reopened.prepare('SELECT draft_only FROM node_files').pluck().get(), 0)
      reopened.close()
    }
  } finally { await cleanup() }
})
