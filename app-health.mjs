// App-Health endpoint telemetry: per-route method/status/duration shipped to
// the ingest collector. Dependency-free — the ingest wire format is a single
// POST. Full measurement requires APP_HEALTH_ENDPOINT_TELEMETRY='1' and
// APP_HEALTH_INGEST_KEY is set (secret, not vars: a same-name vars entry
// replaces the secret on deploy). Telemetry can never fail a request. Paths
// collapse to route templates — raw slugs never leave the worker.

const INGEST_ENDPOINT = 'https://ingest.sassmaker.com/v1/ingest';
const API_GROUPS = new Set([
  'agent-waitlist',
  'ai',
  'auth',
  'chat',
  'contact',
  'demo-chat',
  'email',
  'import',
  'onboarding',
  'pages',
  'settings',
  'track',
  'uploads',
  'v1',
  'welcome',
]);

// Karte's primary surface is /<slug>[/newspaper|/roast|/encyclopedia] — the
// first path segment is dynamic. Known static roots pass through verbatim.
const STATIC_ROOTS = new Set([
  'api',
  '_next',
  'assets',
  'static',
  'about',
  'privacy',
  'terms',
  'login',
  'health',
  'changelog',
  'contact',
  'pricing',
  'methodology',
  'developers',
  'llms.txt',
  'llms-full.txt',
  'index.md',
  'sitemap.xml',
  'robots.txt',
  'humans.txt',
  'manifest.webmanifest',
  'favicon.ico',
  'opengraph-image',
]);

function routeFor(pathname) {
  const p = pathname.replace(/\/+$/, '') || '/';
  const segments = p.split('/').filter(Boolean);
  if (segments.length === 0) return '/';
  const first = segments[0];
  if (STATIC_ROOTS.has(first)) {
    if (first === 'api') {
      const group = segments[1];
      return group && API_GROUPS.has(group) ? `/api/${group}` : '/api';
    }
    return `/${first}`;
  }
  const suffix = segments.slice(1).join('/');
  if (['newspaper', 'roast', 'encyclopedia'].includes(suffix))
    return `/:slug/${suffix}`;
  if (suffix === '') return '/:slug';
  return null;
}

// Keep sampled failures separate from endpoint totals and rates. One background
// delivery per five minutes per active isolate, even during a sustained outage.
let nextFailureAt = 0;

function reportFailure(request, status, env, ctx) {
  if (status < 500 || env?.APP_HEALTH_ENDPOINT_TELEMETRY !== undefined || !ctx)
    return;
  const now = Date.now();
  if (now < nextFailureAt) return;
  try {
    const key = env?.APP_HEALTH_INGEST_KEY?.trim();
    const route = routeFor(new URL(request.url).pathname);
    if (!key || !route) return;
    nextFailureAt = now + 300_000;
    const body = JSON.stringify({
      batch_id: crypto.randomUUID(),
      schema_version: 'v1',
      environment: env.APP_HEALTH_ENVIRONMENT?.trim() || 'production',
      logs: [
        {
          log_id: crypto.randomUUID(),
          timestamp: now,
          event: 'request.failed',
          level: 'error',
          props: { route, status },
        },
      ],
    });
    ctx.waitUntil(
      fetch('https://ingest.sassmaker.com/v1/logs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body,
      }).catch(() => undefined),
    );
  } catch {
    // Optional logging cannot change the response.
  }
}

export function observeRequest(request, response, durationMs, env, ctx) {
  if (env?.APP_HEALTH_ENDPOINT_TELEMETRY !== '1') {
    reportFailure(request, response.status, env, ctx);
    return;
  }
  const key =
    typeof env?.APP_HEALTH_INGEST_KEY === 'string'
      ? env.APP_HEALTH_INGEST_KEY.trim()
      : '';
  const route = routeFor(new URL(request.url).pathname);
  if (!key || !route) return;
  const batch = {
    batch_id: crypto.randomUUID(),
    schema_version: 'v1',
    runtime: 'worker',
    environment: 'production',
    events: [
      {
        event_id: crypto.randomUUID(),
        timestamp: Date.now(),
        method: request.method,
        route,
        status_code: response.status,
        duration_ms: Math.max(0, Math.round(durationMs)),
      },
    ],
  };
  try {
    ctx.waitUntil(
      fetch(INGEST_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(batch),
      }).catch(() => undefined),
    );
  } catch {
    // Telemetry must never take down the request path.
  }
}
