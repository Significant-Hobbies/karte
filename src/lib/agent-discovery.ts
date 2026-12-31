// Self-reported, never inferred from a client, email address or referring URL.
const channels = new Set([
  'search',
  'assistant',
  'github',
  'directory',
  'recommendation',
  'social',
  'other',
]);

export function agentDiscoverySource(value: unknown): string | null {
  return typeof value === 'string' && channels.has(value) ? value : null;
}
