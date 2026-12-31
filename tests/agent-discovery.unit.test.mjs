import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { agentDiscoverySource } from '../src/lib/agent-discovery.ts';

test('keeps explicit channels only and preserves unattributed keys', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE apiKeys (id INTEGER PRIMARY KEY); INSERT INTO apiKeys DEFAULT VALUES;',
    );
    db.exec(readFileSync('migrations/d1/011_agent_discovery.sql', 'utf8'));
    expect(
      db.prepare('SELECT discoverySource FROM apiKeys').get().discoverySource,
    ).toBeNull();
    for (const input of [
      'assistant',
      'github',
      'social',
      'search',
      'directory',
      'other',
      'recommendation',
    ]) {
      expect(agentDiscoverySource(input)).toBe(input);
      expect(
        db.prepare('INSERT INTO apiKeys(discoverySource) VALUES (?)').run(input)
          .changes,
      ).toBe(1);
    }
    for (const value of [
      null,
      undefined,
      {},
      [],
      true,
      '',
      'https://example.org',
      'a@example.org',
      'search?utm_id=123',
      'constructor',
    ])
      expect(agentDiscoverySource(value)).toBeNull();
    expect(() =>
      db.exec("INSERT INTO apiKeys(discoverySource) VALUES ('private')"),
    ).toThrow();
  } finally {
    db.close();
  }
});

import { execFileSync } from 'node:child_process';
import { vi } from 'vitest';
import { POST } from '@/app/api/auth/agent/verify-code/route';
import { createApiKey } from '@/lib/agent-api-auth';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/agent-auth-guard', () => ({
  assertAgentAuthKeyBudget: () => ({ ok: true }),
  checkAgentAuthRateLimits: () => ({ ok: true }),
}));
vi.mock('@/lib/agent-api-auth', async (original) => ({
  ...(await original()),
  findOrCreateOperator: () => ({ id: 'one', email: 'user@example.org' }),
}));
const { insert, values } = vi.hoisted(() => {
  const values = vi.fn(() => ({ returning: () => [{ id: 'test' }] }));
  return { insert: vi.fn(() => ({ values })), values };
});
vi.mock('@/db', () => ({
  db: {
    insert,
    select: () => ({ from: () => ({ where: () => ({ limit: () => [{}] }) }) }),
    delete: () => ({ where: () => {} }),
  },
}));

test('legacy key creation makes a single unattributed insert', async () => {
  insert.mockClear();
  await createApiKey('one', 'legacy');
  expect(insert).toHaveBeenCalledTimes(1);
  expect(values.mock.lastCall[0].discoverySource).toBeNull();
});

test.each([
  [undefined, null],
  ['search', 'search'],
  ['private@example.org', null],
])(
  'verification stores only allowed categories in one insert (%s)',
  async (source, expected) => {
    const script = readFileSync(
      'public/skills/karte/scripts/agent-card.sh',
      'utf8',
    );
    const helper = script.slice(
      script.indexOf('verification_payload()'),
      script.indexOf('request_json()'),
    );
    const body = JSON.parse(
      execFileSync(
        'bash',
        ['-c', helper + 'verification_payload user@example.org 123456 example'],
        {
          env: { PATH: process.env.PATH, KARTE_DISCOVERY_SOURCE: source ?? '' },
        },
      ),
    );
    expect(body).toEqual({
      email: 'user@example.org',
      code: '123456',
      keyName: 'example',
      ...(expected ? { discoverySource: expected } : {}),
    });
    insert.mockClear();
    const res = await POST(
      new Request('https://example.org/', {
        method: 'POST',
        body: JSON.stringify({ ...body, discoverySource: source }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('discoverySource');
    expect(insert).toHaveBeenCalledTimes(1);
    expect(values.mock.lastCall[0].discoverySource).toBe(expected);
  },
);
