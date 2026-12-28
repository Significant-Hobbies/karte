import { createRemoteJWKSet, jwtVerify } from 'jose';

const issuer = 'https://token.actions.githubusercontent.com';
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`));
const endpoint = 'https://karte.cc/api/internal/daily-actions';
const repository = 'Significant-Hobbies/karte';
const branch = 'refs/heads/main';
const workflow = `${repository}/.github/workflows/daily-actions.yml@${branch}`;
const subjects = new Set([
  'repo:Significant-Hobbies/karte:ref:refs/heads/main',
  'repo:Significant-Hobbies@125749502/karte@1173915970:ref:refs/heads/main',
]);

function authorized(p) {
  return (
    p.aud === endpoint &&
    p.repository === repository &&
    p.repository_id === '1173915970' &&
    p.repository_owner_id === '125749502' &&
    p.ref === branch &&
    p.ref_type === 'branch' &&
    subjects.has(p.sub) &&
    p.workflow_ref === workflow &&
    (p.job_workflow_ref === undefined || p.job_workflow_ref === workflow) &&
    p.runner_environment === 'github-hosted' &&
    p.event_name === 'schedule' &&
    p.run_attempt === '1'
  );
}

// Drizzle stores pages.createdAt as Unix seconds. Never infer an empty day
// from an incomplete scan, unknown timestamps or a missing aggregate.
const sql = `
WITH bounded AS MATERIALIZED (
  SELECT createdAt, published FROM pages NOT INDEXED LIMIT 5001
)
SELECT CASE WHEN count(*) <= 5000 AND count(*) = count(
  CASE WHEN typeof(createdAt) = 'integer' AND createdAt BETWEEN 0 AND 9999999999 THEN 1 END
) THEN count(CASE WHEN createdAt >= ?1 AND createdAt < ?2 AND published = 1 THEN 1 END)
END AS total FROM bounded`;

export async function dailyActions(
  request,
  env,
  keySet = keys,
  now = Date.now(),
) {
  const headers = { 'Cache-Control': 'no-store' };
  const reject = (status) => new Response(null, { status, headers });
  if (
    request.url !== endpoint ||
    request.method !== 'POST' ||
    request.headers.has('origin')
  )
    return reject(404);
  const token = request.headers
    .get('authorization')
    ?.match(/^Bearer ([A-Za-z0-9_.-]{32,8192})$/)?.[1];
  if (!token) return reject(401);
  const result = await jwtVerify(token, keySet, {
    issuer,
    audience: endpoint,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'nbf'],
    maxTokenAge: '5m',
    currentDate: new Date(now),
  }).catch(() => null);
  if (!result || !authorized(result.payload)) return reject(403);

  const offset = 19800;
  const end = Math.floor((now / 1000 + offset) / 86400) * 86400 - offset;
  const start = end - 86400;
  try {
    if (request.body && !(await request.body.getReader().read()).done)
      return reject(404);
    const row = await env.DB.prepare(sql).bind(start, end).first();
    if (!Number.isSafeInteger(row?.total) || row.total < 0 || row.total > 5000)
      return reject(503);
    const date = new Date((start + offset) * 1000).toISOString().slice(0, 10);
    return Response.json({ date, count: row.total }, { headers });
  } catch {
    return reject(503);
  }
}
