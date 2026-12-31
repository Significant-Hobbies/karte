import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { dailyActions } from '../daily-actions.mjs';

const now = Date.parse('2026-01-01T18:30:00Z');
const endpoint = 'https://karte.cc/api/internal/daily-actions';
const pair = await generateKeyPair('RS256');
const claims = {
  iss: 'https://token.actions.githubusercontent.com',
  aud: endpoint,
  iat: now / 1000,
  exp: now / 1000 + 300,
  nbf: now / 1000 - 10,
  repository: 'Significant-Hobbies/karte',
  repository_id: '1173915970',
  repository_owner_id: '125749502',
  ref: 'refs/heads/main',
  ref_type: 'branch',
  sub: 'repo:Significant-Hobbies/karte:ref:refs/heads/main',
  workflow_ref:
    'Significant-Hobbies/karte/.github/workflows/daily-actions.yml@refs/heads/main',
  runner_environment: 'github-hosted',
  event_name: 'schedule',
  run_attempt: '1',
};

async function call(DB, overrides = {}, url = endpoint, options = {}) {
  const token = await new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(pair.privateKey);
  return dailyActions(
    new Request(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      ...options,
    }),
    { DB },
    pair.publicKey,
    now,
  );
}

test('rejects every untrusted context before D1', async () => {
  let reads = 0;
  const db = {
    prepare() {
      reads++;
    },
  };
  for (const key of [...Object.keys(claims), 'job_workflow_ref']) {
    const res = await call(db, { [key]: 'wrong' });
    assert.equal(res.status, 403, key);
    assert.equal(await res.text(), '');
  }
  for (const overrides of [
    { run_attempt: '2' },
    { event_name: 'workflow_dispatch' },
    { exp: now / 1000 - 1 },
  ]) {
    assert.equal((await call(db, overrides)).status, 403);
  }
  assert.equal((await call(db, {}, `${endpoint}?date=2025-01-01`)).status, 404);
  assert.equal((await call(db, {}, endpoint, { body: '{}' })).status, 404);
  assert.equal((await call(db, {}, endpoint, { method: 'GET' })).status, 404);
  assert.equal((await call(db, {}, endpoint, { headers: {} })).status, 401);
  assert.equal(reads, 0);
});

test('one bounded query per success, IST boundaries, retention and unknowns', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(
    'CREATE TABLE pages(createdAt INTEGER, published INTEGER, updatedAt INTEGER)',
  );
  const insert = sqlite.prepare(
    'INSERT INTO pages(createdAt,published) VALUES (?,?)',
  );
  let reads = 0;
  const db = {
    prepare(sql) {
      assert.match(sql, /LIMIT 5001/);
      const statement = sqlite.prepare(sql);
      return {
        bind: (...values) => ({
          first: () => {
            reads++;
            return statement.get(...values);
          },
        }),
      };
    },
  };
  const empty = await call(db, {}, endpoint, { body: '' });
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await empty.json(), { date: '2026-01-01', count: 0 });
  const end = now / 1000;
  for (const offset of [-86401, -86400, -1, 0]) insert.run(end + offset, 1);
  insert.run(end - 1, 0);
  const response = await call(db, {
    sub: 'repo:Significant-Hobbies@125749502/karte@1173915970:ref:refs/heads/main',
    job_workflow_ref: claims.workflow_ref,
  });
  assert.deepEqual(await response.json(), { date: '2026-01-01', count: 2 });
  for (const ms of [-86400001, -86400000, -1, 0])
    insert.run(end * 1000 + ms, 1);
  const legacy = sqlite.prepare('INSERT INTO pages VALUES (NULL,1,?)');
  legacy.run(end - 86401);
  legacy.run((end - 86400) * 1000 - 1);
  assert.equal((await (await call(db)).json()).count, 4);
  for (const invalid of [null, 0, end - 86400, end * 1000, 'bad']) {
    legacy.run(invalid);
    assert.equal((await call(db)).status, 503);
    sqlite.exec('DELETE FROM pages WHERE rowid = last_insert_rowid()');
  }
  insert.run(12345678901, 1);
  assert.equal((await call(db)).status, 503);
  sqlite.exec('DELETE FROM pages');
  for (let i = 0; i < 5001; i++) insert.run(end - 1, 1);
  assert.equal((await call(db)).status, 503);
  assert.equal(reads, 10);
});
