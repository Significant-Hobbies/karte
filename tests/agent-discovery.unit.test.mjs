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
