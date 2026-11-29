import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.ANIME_API_BASE = 'https://anime-api-red-pi.vercel.app';
process.env.IMG_HOST_ALLOW = 'otakudesu.example,example.com';
process.env.HEALTH_TOKEN = 'secret-token';

const require = createRequire(import.meta.url);
const jsonProxy = require('../api/otakudesu.js');
const imgProxy = require('../api/img.js');
const health = require('../api/health.js');

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    end(b) { this.body = b; return this; },
  };
}
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin', host: 'hanime.test', 'x-real-ip': '203.0.113.7' };
const call = async (handler, url, query = {}, headers = SAME_ORIGIN) => {
  const res = mockRes();
  await handler({ method: 'GET', url, query, headers }, res);
  return res;
};
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);

test('json proxy: forwards payload with CDN cache header', async () => {
  let seen;
  globalThis.fetch = async (u) => { seen = String(u); return new Response(JSON.stringify({ statusCode: 200, data: { ongoing: [] } }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  const res = await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] });
  assert.equal(res.statusCode, 200);
  assert.equal(seen, 'https://anime-api-red-pi.vercel.app/otakudesu/home');
  assert.match(res.headers['cache-control'], /s-maxage=300/);
});

test('json proxy: search forwards trimmed q only', async () => {
  let seen;
  globalThis.fetch = async (u) => { seen = String(u); return Response.json({ statusCode: 200, data: { animeList: [] } }); };
  await call(jsonProxy, '/api/otakudesu/search?q=%20naruto%20&x=1', { path: ['search'] });
  assert.equal(seen, 'https://anime-api-red-pi.vercel.app/otakudesu/search?q=naruto');
});

test('json proxy: rejects unknown routes, traversal, empty search', async () => {
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  for (const [url, path] of [
    ['/api/otakudesu/admin', ['admin']],
    ['/api/otakudesu/anime/..', ['anime', '..']],
    ['/api/otakudesu/anime/a/b', ['anime', 'a', 'b']],
    ['/api/otakudesu/search', ['search']],
    ['/api/otakudesu/anime', ['anime']],
  ]) assert.equal((await call(jsonProxy, url, { path })).statusCode, 400, url);
});

test('json proxy: upstream 403 is retried then surfaced as 502, never cached', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('blocked', { status: 403 }); };
  const res = await call(jsonProxy, '/api/otakudesu/anime/x', { path: ['anime', 'x'] });
  assert.equal(calls, 2);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.upstreamStatus, 403);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('json proxy: falls through to the next upstream and reports body snippet on total failure', async () => {
  const savedBase = process.env.ANIME_API_BASE;
  process.env.ANIME_API_BASE = 'https://a.example, https://b.example/';
  try {
    const seen = [];
    globalThis.fetch = async (u) => { seen.push(String(u)); return String(u).startsWith('https://a.example') ? new Response('<b>Blocked</b> by WAF', { status: 403 }) : Response.json({ statusCode: 200, data: {} }); };
    assert.equal((await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] })).statusCode, 200);
    assert.deepEqual(seen, ['https://a.example/otakudesu/home', 'https://b.example/otakudesu/home']);

    globalThis.fetch = async () => new Response('<b>Blocked</b> by WAF', { status: 403 });
    const res = await call(jsonProxy, '/api/otakudesu/episode/fallback-fail', { path: ['episode', 'fallback-fail'] });
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.detail, 'Blocked by WAF');
    assert.equal(JSON.stringify(res.body).includes('a.example'), false, 'upstream host must not leak to clients');
  } finally { process.env.ANIME_API_BASE = savedBase; }
});

test('health: reports each upstream', async () => {
  globalThis.fetch = async () => new Response('{"x":1}', { status: 403, headers: { 'content-type': 'application/json', server: 'cloudflare' } });
  assert.equal((await call(health, '/api/health', {})).statusCode, 404);
  assert.equal((await call(health, '/api/health?token=wrong', { token: 'wrong' })).statusCode, 404);
  const res = await call(health, '/api/health?token=secret-token', { token: 'secret-token' });
  assert.equal(res.body.ok, false);
  assert.equal(res.body.results[0].status, 403);
  assert.equal(res.body.results[0].server, 'cloudflare');
});

test('json proxy: 403 then 200 recovers on retry', async () => {
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? new Response('x', { status: 403 }) : Response.json({ statusCode: 200, data: {} }));
  assert.equal((await call(jsonProxy, '/api/otakudesu/episode/e1', { path: ['episode', 'e1'] })).statusCode, 200);
});

test('json proxy: upstream 404 stays 404; HTML body becomes 502', async () => {
  globalThis.fetch = async () => new Response('nf', { status: 404 });
  assert.equal((await call(jsonProxy, '/api/otakudesu/anime/x', { path: ['anime', 'x'] })).statusCode, 404);
  globalThis.fetch = async () => new Response('<html>', { status: 200 });
  assert.equal((await call(jsonProxy, '/api/otakudesu/anime/x', { path: ['anime', 'x'] })).statusCode, 502);
});

test('json proxy: path falls back to req.url when req.query.path is absent', async () => {
  let seen;
  globalThis.fetch = async (u) => { seen = String(u); return Response.json({ ok: 1 }); };
  await call(jsonProxy, '/api/otakudesu/server/a%20b', {});
  assert.equal(seen, 'https://anime-api-red-pi.vercel.app/otakudesu/server/a%20b');
});

test('img proxy: serves jpeg, sends same-site Referer, upgrades http', async () => {
  let seen;
  globalThis.fetch = async (u, init) => { seen = { url: String(u), referer: init.headers.Referer }; return new Response(JPEG, { status: 200, headers: { 'content-type': 'application/octet-stream' } }); };
  const res = await call(imgProxy, '/api/img', { u: 'http://otakudesu.example/wp-content/a.jpg' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/jpeg');
  assert.equal(seen.url, 'https://otakudesu.example/wp-content/a.jpg');
  assert.equal(seen.referer, 'https://otakudesu.example/');
  assert.match(res.headers['cache-control'], /s-maxage=2592000/);
});

test('img proxy: blocks internal targets', async () => {
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  for (const u of ['https://127.0.0.1/a.jpg', 'https://localhost/a.jpg', 'https://169.254.169.254/x', 'https://[::1]/x', 'https://intranet/a.jpg', 'https://svc.internal/a.jpg', 'https://a.com:8443/x', 'https://user:pw@a.com/x', 'ftp://a.com/x', 'file:///etc/passwd', ''])
    assert.equal((await call(imgProxy, '/api/img', { u })).statusCode, 400, u);
});

test('img proxy: redirect into an internal host is refused', async () => {
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest' } });
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://cdn.example.com/a.jpg' })).statusCode, 502);
});

test('img proxy: follows a safe redirect', async () => {
  let n = 0;
  globalThis.fetch = async () => (++n === 1 ? new Response(null, { status: 301, headers: { location: '/real.jpg' } }) : new Response(JPEG, { status: 200 }));
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://cdn.example.com/a.jpg' })).statusCode, 200);
});

test('img proxy: rejects SVG/HTML even when labelled image/*', async () => {
  globalThis.fetch = async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://cdn.example.com/a.jpg' })).statusCode, 415);
});

test('img proxy: size cap and upstream 403/404 mapping', async () => {
  globalThis.fetch = async () => new Response(Buffer.concat([JPEG, Buffer.alloc(7 * 1024 * 1024)]), { status: 200 });
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://cdn.example.com/big.jpg' })).statusCode, 502);
  globalThis.fetch = async () => new Response('', { status: 403 });
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://cdn.example.com/a.jpg' })).statusCode, 502);
  globalThis.fetch = async () => new Response('', { status: 404 });
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://cdn.example.com/a.jpg' })).statusCode, 404);
});

test('json proxy: serves last good payload (X-Stale) when upstream later fails', async () => {
  globalThis.fetch = async () => Response.json({ statusCode: 200, data: { marker: 'fresh' } });
  assert.equal((await call(jsonProxy, '/api/otakudesu/anime/stale-1', { path: ['anime', 'stale-1'] })).statusCode, 200);
  globalThis.fetch = async () => Response.json({ statusCode: 403, data: null }, { status: 403 });
  const res = await call(jsonProxy, '/api/otakudesu/anime/stale-1', { path: ['anime', 'stale-1'] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-stale'], '1');
  assert.equal(res.body.data.marker, 'fresh');
  const other = await call(jsonProxy, '/api/otakudesu/anime/never-seen', { path: ['anime', 'never-seen'] });
  assert.equal(other.statusCode, 502);
});

test('json proxy: ANIME_SOURCE switches the upstream route prefix', async () => {
  process.env.ANIME_SOURCE = 'otakudesu';
  try {
    let seen;
    globalThis.fetch = async (u) => { seen = String(u); return Response.json({ statusCode: 200, data: {} }); };
    await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] });
    assert.equal(seen, 'https://anime-api-red-pi.vercel.app/otakudesu/home');
  } finally { delete process.env.ANIME_SOURCE; }
});

test('guard: cross-site and header-less requests are refused, same-origin passes', async () => {
  globalThis.fetch = async () => Response.json({ statusCode: 200, data: {} });
  const url = '/api/otakudesu/home';
  assert.equal((await call(jsonProxy, url, { path: ['home'] }, { 'sec-fetch-site': 'cross-site', host: 'hanime.test' })).statusCode, 403);
  assert.equal((await call(jsonProxy, url, { path: ['home'] }, { host: 'hanime.test' })).statusCode, 403);
  assert.equal((await call(jsonProxy, url, { path: ['home'] }, { origin: 'https://evil.example', host: 'hanime.test' })).statusCode, 403);
  assert.equal((await call(jsonProxy, url, { path: ['home'] }, { referer: 'https://hanime.test/x', host: 'hanime.test' })).statusCode, 200);
  assert.equal((await call(jsonProxy, url, { path: ['home'] }, { 'sec-fetch-site': 'none', host: 'hanime.test' })).statusCode, 200);
});

test('guard: per-IP rate limit answers 429 with Retry-After', async () => {
  globalThis.fetch = async () => Response.json({ statusCode: 200, data: {} });
  const headers = { 'sec-fetch-site': 'same-origin', host: 'hanime.test', 'x-real-ip': '198.51.100.99' };
  let last;
  for (let i = 0; i < 91; i++) last = await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] }, headers);
  assert.equal(last.statusCode, 429);
  assert.ok(Number(last.headers['retry-after']) >= 1);
  const other = await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] }, { ...headers, 'x-real-ip': '198.51.100.100' });
  assert.equal(other.statusCode, 200);
});

test('img proxy: hosts outside the allowlist are refused', async () => {
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://evil.net/a.jpg' })).statusCode, 400);
});

test('json proxy: missing ANIME_API_BASE is a 500, not a leak', async () => {
  const saved = process.env.ANIME_API_BASE;
  delete process.env.ANIME_API_BASE;
  try {
    const res = await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] });
    assert.equal(res.statusCode, 500);
  } finally { process.env.ANIME_API_BASE = saved; }
});

test('upstream bypass secret is sent as x-vercel-protection-bypass', async () => {
  process.env.UPSTREAM_BYPASS_SECRET = 'bypass-123';
  try {
    let headers;
    globalThis.fetch = async (u, init) => { headers = init.headers; return Response.json({ statusCode: 200, data: {} }); };
    await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] });
    assert.equal(headers['x-vercel-protection-bypass'], 'bypass-123');
  } finally { delete process.env.UPSTREAM_BYPASS_SECRET; }
});

test('json proxy: upstream 404 message is surfaced', async () => {
  globalThis.fetch = async () => Response.json({ statusCode: 404, statusMessage: 'Not Found', message: 'Episode tidak ada' }, { status: 404 });
  const res = await call(jsonProxy, '/api/otakudesu/episode/zzz', { path: ['episode', 'zzz'] });
  assert.equal(res.statusCode, 404);
  assert.match(res.body.error, /Episode tidak ada/);
});

test('json proxy: rewrite-style query (route/id/q) is understood', async () => {
  const seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); return Response.json({ statusCode: 200, data: {} }); };
  await call(jsonProxy, '/api/otakudesu?route=episode&id=abc-def', { route: 'episode', id: 'abc-def' });
  await call(jsonProxy, '/api/otakudesu?route=search&q=jojo', { route: 'search', q: 'jojo' });
  assert.deepEqual(seen, [
    'https://anime-api-red-pi.vercel.app/otakudesu/episode/abc-def',
    'https://anime-api-red-pi.vercel.app/otakudesu/search?q=jojo',
  ]);
});

/* ---------- /api/social ---------- */
const social = require('../api/social.js');

function fakeRedis() {
  const sets = new Map(), lists = new Map(), keys = new Map();
  const run = ([cmd, key, ...a]) => {
    switch (cmd) {
      case 'SCARD': return (sets.get(key) || new Set()).size;
      case 'SISMEMBER': return (sets.get(key) || new Set()).has(a[0]) ? 1 : 0;
      case 'SADD': { const s = sets.get(key) || new Set(); const had = s.has(a[0]); s.add(a[0]); sets.set(key, s); return had ? 0 : 1; }
      case 'SREM': { const s = sets.get(key) || new Set(); return s.delete(a[0]) ? 1 : 0; }
      case 'LPUSH': { const l = lists.get(key) || []; l.unshift(a[0]); lists.set(key, l); return l.length; }
      case 'LTRIM': { lists.set(key, (lists.get(key) || []).slice(Number(a[0]), Number(a[1]) + 1)); return 'OK'; }
      case 'LRANGE': return (lists.get(key) || []).slice(Number(a[0]), Number(a[1]) + 1);
      case 'LLEN': return (lists.get(key) || []).length;
      case 'SET': if (keys.has(key)) return null; keys.set(key, a[0]); return 'OK';
      default: throw new Error(`unsupported ${cmd}`);
    }
  };
  return async (_u, init) => Response.json(JSON.parse(init.body).map((c) => ({ result: run(c) })));
}
const post = async (body, ep = 'eps-1') => {
  const res = mockRes();
  await social({ method: 'POST', url: `/api/social?ep=${ep}`, query: { ep }, headers: SAME_ORIGIN, body }, res);
  return res;
};
const UID = 'user-aaaa-1111';

test('social: 503 when redis is not configured', async () => {
  delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const res = await call(social, '/api/social?ep=x', { ep: 'x' });
  assert.equal(res.statusCode, 503);
});

test('social: like toggles, comment stored and listed, links and cooldown rejected', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 't';
  globalThis.fetch = fakeRedis();

  assert.equal((await post({ action: 'like', uid: UID })).body.liked, true);
  assert.equal((await post({ action: 'like', uid: UID })).body.liked, false);
  assert.equal((await post({ action: 'like', uid: UID })).body.likes, 1);

  const ok = await post({ action: 'comment', uid: UID, name: ' Budi ', text: 'Seru <b>banget</b>' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.comment.name, 'Budi');
  assert.equal((await post({ action: 'comment', uid: UID, text: 'lagi' })).statusCode, 429);
  assert.equal((await post({ action: 'comment', uid: 'user-bbbb-2222', text: 'cek https://spam.example' })).statusCode, 400);
  assert.equal((await post({ action: 'comment', uid: 'user-cccc-3333', text: '   ' })).statusCode, 400);

  const got = await call(social, `/api/social?ep=eps-1&uid=${UID}`, { ep: 'eps-1', uid: UID });
  assert.equal(got.body.likes, 1);
  assert.equal(got.body.liked, true);
  assert.equal(got.body.total, 1);
  assert.equal(got.body.comments[0].text, 'Seru <b>banget</b>'); // disimpan apa adanya, UI memakai textContent
});

test('social: rejects bad ep, bad uid, cross-site', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 't';
  globalThis.fetch = fakeRedis();
  assert.equal((await post({ action: 'like', uid: UID }, '..')).statusCode, 400);
  assert.equal((await post({ action: 'like', uid: 'x' })).statusCode, 400);
  const res = await call(social, '/api/social?ep=x', { ep: 'x' }, { 'sec-fetch-site': 'cross-site', host: 'hanime.test' });
  assert.equal(res.statusCode, 403);
});

/* ---------- ALLOWED_HOSTS & UPSTREAM_API_KEY ---------- */
test('guard: ALLOWED_HOSTS blocks other hosts, allows listed host', async () => {
  process.env.ALLOWED_HOSTS = 'ngeanime.web.id';
  globalThis.fetch = async () => Response.json({ statusCode: 200, data: { ongoing: [] } });
  const bad = await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] }, { 'sec-fetch-site': 'same-origin', host: 'ngeanime.vercel.app', 'x-real-ip': '203.0.113.50' });
  assert.equal(bad.statusCode, 403);
  const ok = await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] }, { 'sec-fetch-site': 'same-origin', host: 'ngeanime.web.id', 'x-real-ip': '203.0.113.51' });
  assert.equal(ok.statusCode, 200);
  delete process.env.ALLOWED_HOSTS;
});

test('upstream: sends x-api-key when UPSTREAM_API_KEY is set', async () => {
  process.env.UPSTREAM_API_KEY = 'k-123';
  let headers;
  globalThis.fetch = async (_u, init) => { headers = init.headers; return Response.json({ statusCode: 200, data: {} }); };
  await call(jsonProxy, '/api/otakudesu/home', { path: ['home'] }, { 'sec-fetch-site': 'same-origin', host: 'h.test', 'x-real-ip': '203.0.113.52' });
  assert.equal(headers['x-api-key'], 'k-123');
  delete process.env.UPSTREAM_API_KEY;
});

/* ---------- /api/otakudesu ongoing & completed ---------- */
test('proxy: ongoing/completed forward page param, reject bad page', async () => {
  const urls = [];
  globalThis.fetch = async (u) => { urls.push(String(u)); return Response.json({ statusCode: 200, data: { animeList: [] }, pagination: { hasNextPage: false } }); };
  const h = { 'sec-fetch-site': 'same-origin', host: 'h.test' };
  const ok1 = await call(jsonProxy, '/api/otakudesu/ongoing', { path: ['ongoing'] }, { ...h, 'x-real-ip': '203.0.113.60' });
  assert.equal(ok1.statusCode, 200);
  const ok2 = await call(jsonProxy, '/api/otakudesu/completed?page=3', { path: ['completed'], page: '3' }, { ...h, 'x-real-ip': '203.0.113.61' });
  assert.equal(ok2.statusCode, 200);
  assert.ok(urls.some((u) => u.endsWith('/completed?page=3')), urls.join(','));
  assert.ok(urls.some((u) => u.endsWith('/ongoing')), urls.join(','));
  const bad = await call(jsonProxy, '/api/otakudesu/ongoing?page=0', { path: ['ongoing'], page: '0' }, { ...h, 'x-real-ip': '203.0.113.62' });
  assert.equal(bad.statusCode, 400);
});

test('vercel.json: robots.txt and sitemap.xml are not rewritten to the SPA', async () => {
  const v = JSON.parse((await import('node:fs')).readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const spa = v.rewrites.find((r) => r.destination === '/index.html');
  const re = new RegExp(`^${spa.source.replace(/^\//, '/').replace(/\(\(\?!/, '(?!').replace(/\)\.\*\)$/, ').*')}$`);
  assert.equal(re.test('/robots.txt'), false);
  assert.equal(re.test('/sitemap.xml'), false);
  assert.equal(re.test('/anime/abc'), true);
  assert.equal(re.test('/api/otakudesu/home'), false);
});

test('proxy: oploverz maps ongoing/completed to /anime filters and directory to /anime', async () => {
  process.env.ANIME_SOURCE = 'oploverz';
  const urls = [];
  globalThis.fetch = async (u) => { urls.push(String(u)); return Response.json({ statusCode: 200, data: {} }); };
  const h = { 'sec-fetch-site': 'same-origin', host: 'h.test' };
  try {
    await call(jsonProxy, '/api/otakudesu/ongoing', { path: ['ongoing'] }, { ...h, 'x-real-ip': '203.0.113.70' });
    await call(jsonProxy, '/api/otakudesu/completed?page=2', { path: ['completed'], page: '2' }, { ...h, 'x-real-ip': '203.0.113.71' });
    await call(jsonProxy, '/api/otakudesu/directory', { path: ['directory'] }, { ...h, 'x-real-ip': '203.0.113.72' });
  } finally { delete process.env.ANIME_SOURCE; }
  assert.ok(urls.some((u) => u.endsWith('/oploverz/anime?status=ongoing&order=update')), urls.join(','));
  assert.ok(urls.some((u) => u.endsWith('/oploverz/anime?status=completed&order=update&page=2')), urls.join(','));
  assert.ok(urls.some((u) => u.endsWith('/oploverz/anime')), urls.join(','));
});

/* ---------- safety, franchise grouping, directory ---------- */
test('safety: judol text is flagged, anime titles are not', async () => {
  const { isSpam, embedAllowed } = await import('../public/js/safety.js');
  for (const bad of ['SLOT GACOR hari ini maxwin', 'Daftar situs judi online resmi', 'Bonus new member 100% deposit pulsa', 'Togel 4D hongkong'])
    assert.equal(isSpam(bad), true, bad);
  for (const ok of ['Shingeki no Kyojin: The Final Season', 'Kakegurui Season 2', 'Black Clover', 'One Piece', 'Tokyo Revengers S4: Santen Sensou-hen'])
    assert.equal(isSpam(ok), false, ok);
  assert.equal(embedAllowed('https://www.blogger.com/video.g?token=x'), true);
  assert.equal(embedAllowed('https://r4.googlevideo.com/x'), true);
  assert.equal(embedAllowed('https://evil.example/ads'), false);
  assert.equal(embedAllowed('https://blogger.com.evil.example/x'), false);
  assert.equal(embedAllowed('http://www.blogger.com/x'), false);
  assert.equal(embedAllowed('javascript:alert(1)'), false);
});

test('safety: CSP frame-src in vercel.json matches EMBED_HOSTS', async () => {
  const { EMBED_HOSTS } = await import('../public/js/safety.js');
  const fs = await import('node:fs');
  const v = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const csp = v.headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value;
  const frame = /frame-src ([^;]+);/.exec(csp)[1].split(/\s+/);
  for (const h of EMBED_HOSTS) {
    assert.ok(frame.includes(`https://${h}`) && frame.includes(`https://*.${h}`), `frame-src missing ${h}`);
  }
  assert.equal(frame.length, EMBED_HOSTS.length * 2);
  assert.ok(!frame.includes('https:'));
});

test('social: comment spam is rejected server-side', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 't';
  globalThis.fetch = fakeRedis();
  const r = await post({ action: 'comment', uid: 'user-spam-0001', text: 'main slot gacor maxwin tiap hari' }, 'eps-spam');
  assert.equal(r.statusCode, 400);
});

test('client: franchiseKey groups seasons, directory parses sections', async () => {
  const api = await import('../public/js/api.js');
  const k = api.franchiseKey;
  assert.equal(k('Shingeki no Kyojin S3 (Episode 1 – 22) Subtitle Indonesia'), 'shingeki no kyojin');
  assert.equal(k('Shingeki no Kyojin: The Final Season – Kanketsu-hen Sub Indo'), 'shingeki no kyojin');
  assert.equal(k('Shingeki no Kyojin Season 2 BD (Episode 1 – 12) Subtitle Indonesia'), 'shingeki no kyojin');
  assert.equal(k('Tokyo Revengers S4: Santen Sensou-hen'), 'tokyo revengers');
  assert.notEqual(k('Shingeki no Bahamut: Genesis'), k('Shingeki no Kyojin'));
  globalThis.fetch = async (u) => {
    const url = String(u);
    if (url.includes('/directory')) return Response.json({ statusCode: 200, data: { sectionList: [
      { letter: 'S', animeList: [
        { title: 'Shingeki no Kyojin', slug: 'snk', href: 'https://x/anime/snk/' },
        { title: 'Shingeki no Kyojin Season 2', slug: 'snk-2', href: 'https://x/anime/snk-2/' },
        { title: 'Shingeki no Kyojin: The Final Season', slug: 'snk-final', href: 'https://x/anime/snk-final/' },
        { title: 'Situs Slot Gacor Maxwin', slug: 'spam', href: 'https://x/anime/spam/' },
        { title: 'Shingeki no Bahamut', slug: 'bahamut', href: 'https://x/anime/bahamut/' } ] } ] } });
    return Response.json({ statusCode: 200, data: { animeList: [{ title: 'Shingeki no Kyojin Season 2', slug: 'snk-2', poster: 'https://i.example/p.jpg', status: 'Completed', href: 'https://x/anime/snk-2/' }] } });
  };
  const dir = await api.getDirectory();
  assert.deepEqual(dir.items.map((x) => x.animeId), ['snk', 'snk-2', 'snk-final', 'bahamut']);
  const rel = await api.getRelatedSeries('Shingeki no Kyojin', 'snk');
  assert.deepEqual(rel.map((x) => x.animeId), ['snk-2', 'snk-final']);
  assert.ok(rel[0].poster, 'poster filled from search');
});
