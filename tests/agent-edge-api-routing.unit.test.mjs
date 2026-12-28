/**
 * Regression guard for the edge shadowing real API routes.
 *
 * `agent-edge.mjs` carried a `path.startsWith('/api/')` catch-all that answered
 * 404 *before* OpenNext ever saw the request, with only `/api/ai` allow-listed
 * above it. Every other `GET /api/*` — `/api/pages`, `/api/v1/agents`, the
 * whole better-auth surface — was 404'd at the edge in production, while POST
 * to the same paths reached its handler.
 *
 * These tests drive the real `worker.mjs` entrypoint with a stubbed OpenNext
 * handler (see `fixtures/open-next-worker-stub.mjs`), so they cover the actual
 * wiring, not a reimplementation of it.
 *
 * The route list is read off the filesystem rather than hard-coded: a route
 * handler added under `src/app/api/` is covered the moment it lands, which is
 * exactly the rot the original hand-maintained allow-list suffered.
 */
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import worker from '../worker.mjs';
import { openNextStub } from './fixtures/open-next-worker-stub.mjs';

const API_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../src/app/api',
);

/** Turn `src/app/api/pages/[pageId]/links/route.ts` into `/api/pages/sample/links`. */
function collectApiRoutePaths(dir, prefix = '/api') {
  const paths = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const dynamic = entry.name.startsWith('[');
      const catchAll =
        entry.name.startsWith('[...') || entry.name.startsWith('[[...');
      const segment = dynamic
        ? catchAll
          ? 'sample/segment'
          : 'sample'
        : entry.name;
      paths.push(
        ...collectApiRoutePaths(join(dir, entry.name), `${prefix}/${segment}`),
      );
    } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
      paths.push(prefix);
    }
  }
  return paths;
}

const API_ROUTE_PATHS = collectApiRoutePaths(API_DIR);

const ctx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
};
const env = { NEXT_PUBLIC_APP_URL: 'https://karte.cc' };

function request(path, { method = 'GET', headers = {} } = {}) {
  return worker.fetch(
    new Request(`https://karte.cc${path}`, {
      method,
      headers: { host: 'karte.cc', ...headers },
    }),
    env,
    ctx,
  );
}

beforeEach(() => {
  openNextStub.reset();
});
afterEach(() => vi.unstubAllGlobals());

it.each(['/create', '/login', '/welcome', '/about', '/privacy', '/terms'])(
  'serves current Next.js HTML and cache policy for %s instead of a prior release',
  async (path) => {
    const match = vi
      .fn()
      .mockResolvedValue(
        new Response('<script src="/removed-chunk.js"></script>'),
      );
    const put = vi.fn();
    vi.stubGlobal('caches', { default: { match, put } });
    openNextStub.handler = () =>
      new Response('current release', {
        headers: {
          'content-type': 'text/html',
          'cache-control': 'private, no-store',
        },
      });
    const response = await request(path);
    expect(await response.text()).toBe('current release');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(openNextStub.calls).toEqual([path]);
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  },
);

describe('edge does not shadow Next.js API routes', () => {
  it('found the route handlers to guard', () => {
    // Sanity check: if this ever hits zero the suite below is vacuous.
    expect(API_ROUTE_PATHS.length).toBeGreaterThan(20);
    expect(API_ROUTE_PATHS).toContain('/api/pages');
    expect(API_ROUTE_PATHS).toContain('/api/auth/sample/segment');
  });

  it('reaches a real API route through the edge on GET', async () => {
    openNextStub.handler = () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const response = await request('/api/pages');

    expect(openNextStub.calls).toEqual(['/api/pages']);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it.each(API_ROUTE_PATHS)('lets GET %s reach Next.js', async (path) => {
    openNextStub.handler = () => new Response('routed', { status: 200 });

    const response = await request(path);

    expect(openNextStub.calls).toEqual([path]);
    expect(response.status).toBe(200);
  });

  it('lets HEAD reach Next.js too', async () => {
    openNextStub.handler = () => new Response(null, { status: 200 });

    const response = await request('/api/pages', { method: 'HEAD' });

    expect(openNextStub.calls).toEqual(['/api/pages']);
    expect(response.status).toBe(200);
  });

  it('does not let an Accept header divert an API route to the markdown 404', async () => {
    openNextStub.handler = () => new Response('routed', { status: 200 });

    const response = await request('/api/pages', {
      headers: { accept: 'text/markdown' },
    });

    expect(openNextStub.calls).toEqual(['/api/pages']);
    expect(response.status).toBe(200);
  });
});

describe('unknown API paths still answer with the JSON 404 envelope', () => {
  it('replaces the Next.js HTML 404 with JSON', async () => {
    openNextStub.handler = () =>
      new Response('<!DOCTYPE html><html><body>404</body></html>', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });

    const response = await request('/api/definitely-not-a-real-path');

    expect(openNextStub.calls).toEqual(['/api/definitely-not-a-real-path']);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      error: {
        code: 'not_found',
        message: 'Unknown API path: /api/definitely-not-a-real-path',
        path: '/api/definitely-not-a-real-path',
      },
    });
  });

  it("leaves a route handler's own JSON 404 body untouched", async () => {
    openNextStub.handler = () =>
      new Response(JSON.stringify({ error: 'page not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });

    const response = await request('/api/pages/999999/links');

    expect(await response.json()).toEqual({ error: 'page not found' });
  });

  it('leaves non-API 404s alone so the HTML error page still renders', async () => {
    openNextStub.handler = () =>
      new Response('<!DOCTYPE html><html><body>404</body></html>', {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });

    const response = await request('/no-such-page');

    expect(openNextStub.calls).toEqual(['/no-such-page']);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('text/html');
  });
});

describe('edge-owned surfaces still work', () => {
  it('serves the Astro guide asset without consulting the old document cache', async () => {
    const match = vi.fn();
    vi.stubGlobal('caches', { default: { match } });
    const response = await worker.fetch(
      new Request('https://karte.cc/ai-link-in-bio', {
        headers: { host: 'karte.cc' },
      }),
      {
        ...env,
        ASSETS: {
          fetch: async () =>
            new Response('current Astro guide', {
              headers: { 'content-type': 'text/html' },
            }),
        },
      },
      ctx,
    );
    expect(await response.text()).toBe('current Astro guide');
    expect(response.headers.get('x-edge-cache')).toBe('ASSET');
    expect(openNextStub.calls).toEqual([]);
    expect(match).not.toHaveBeenCalled();
  });
  it('serves the agent catalog at /api/ai without touching Next.js', async () => {
    const response = await request('/api/ai');

    expect(openNextStub.calls).toEqual([]);
    expect(response.status).toBe(200);
    const catalog = await response.json();
    expect(catalog.name).toBe('Karte');
    expect(catalog.url).toBe('https://karte.cc');
  });

  it('serves source-backed discovery and preserves robots/OpenAPI', async () => {
    openNextStub.handler = () =>
      new Response('# Source-backed public content', {
        headers: { 'content-type': 'text/markdown' },
      });
    for (const path of [
      '/llms.txt',
      '/llms-full.txt',
      '/index.md',
      '/robots.txt',
      '/openapi.json',
    ]) {
      expect((await request(path)).status, path).toBe(200);
    }
    expect(openNextStub.calls).toEqual([
      '/api/ai/discovery',
      '/api/ai/discovery',
      '/api/ai/markdown',
    ]);
  });

  it('still negotiates markdown on the homepage', async () => {
    openNextStub.handler = () =>
      new Response('# Source-backed home', {
        headers: { 'content-type': 'text/markdown' },
      });
    const response = await request('/', {
      headers: { accept: 'text/markdown' },
    });

    expect(openNextStub.calls).toEqual(['/api/ai/markdown']);
    expect(response.headers.get('content-type')).toContain('text/markdown');
  });

  it('still serves the markdown 404 for unknown non-API pages', async () => {
    openNextStub.handler = () => new Response('Not found', { status: 404 });
    const response = await request('/no-such-page', {
      headers: { accept: 'text/markdown' },
    });

    expect(openNextStub.calls).toEqual(['/api/ai/markdown']);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('text/markdown');
  });
});

it.each([
  '/sitemap.xml',
  '/humans.txt',
  '/jane/agent.json',
  '/jane/data.json',
  '/jane/vcard',
])(
  'preserves machine endpoint %s for Markdown-preferring clients',
  async (path) => {
    openNextStub.handler = () =>
      new Response('machine payload', {
        headers: { 'content-type': 'application/json' },
      });
    const response = await request(path, {
      headers: { accept: 'text/markdown, text/html;q=0.9' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('machine payload');
    expect(openNextStub.calls).toEqual([path]);
  },
);
it('custom-domain HTML advertises its rewritten profile Markdown URL', async () => {
  openNextStub.handler = () =>
    new Response('public profile', {
      headers: { 'content-type': 'text/html' },
    });
  const DB = {
    prepare: () => ({
      bind: () => ({
        first: async () => ({
          slug: 'jane',
          status: 'verified',
          published: true,
        }),
      }),
    }),
  };
  for (const path of ['/', '/encyclopedia']) {
    const response = await worker.fetch(
      new Request(`https://jane.example${path}`, {
        headers: { host: 'jane.example' },
      }),
      { ...env, DB },
      ctx,
    );
    expect(response.headers.get('link')).toContain(
      `https://karte.cc/jane${path === '/' ? '' : path}.md`,
    );
  }
});
it('HEAD document fallback never writes a non-GET cache entry', async () => {
  const match = vi.fn();
  const put = vi.fn();
  vi.stubGlobal('caches', { default: { match, put } });
  openNextStub.handler = () =>
    new Response(null, { headers: { 'content-type': 'text/html' } });
  const response = await request('/articles/fixture', { method: 'HEAD' });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('s-maxage=86400');
  expect(match).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it('rejects unauthorized aggregate reads outside telemetry and Next.js', async () => {
  const outbound = vi.fn();
  vi.stubGlobal('fetch', outbound);
  const response = await request('/api/internal/daily-actions', {
    method: 'POST',
  });
  expect(response.status).toBe(401);
  expect(response.headers.get('server-timing')).toBeNull();
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(openNextStub.calls).toEqual([]);
  expect(outbound).not.toHaveBeenCalled();
});
