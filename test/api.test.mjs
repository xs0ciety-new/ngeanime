import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.ANIME_API_BASE = 'https://api.example.test';
process.env.IMG_HOST_ALLOW = 'otakudesu.example,example.com';
process.env.HEALTH_TOKEN = 'secret-token';

const require = createRequire(import.meta.url);
const jsonProxy = require('../api/anime.js');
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

test('img proxy: hosts outside the allowlist are refused', async () => {
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  assert.equal((await call(imgProxy, '/api/img', { u: 'https://evil.net/a.jpg' })).statusCode, 400);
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
test('social: comment spam is rejected server-side', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 't';
  globalThis.fetch = fakeRedis();
  const r = await post({ action: 'comment', uid: 'user-spam-0001', text: 'main slot gacor maxwin tiap hari' }, 'eps-spam');
  assert.equal(r.statusCode, 400);
});


const OK = (data = {}) => Response.json({ success: true, data });
const H = (ip) => ({ 'sec-fetch-site': 'same-origin', host: 'hanime.test', 'x-real-ip': ip });
const UP = 'https://api.example.test/api/v1';

test('proxy: catalog is forwarded with CDN cache header', async () => {
  let seen;
  globalThis.fetch = async (u) => { seen = String(u); return OK({ anime: [] }); };
  const res = await call(jsonProxy, '/api/anime/catalog', { route: 'catalog' });
  assert.equal(res.statusCode, 200);
  assert.equal(seen, `${UP}/catalog`);
  assert.match(res.headers['cache-control'], /s-maxage=120/);
});

test('proxy: routes map to upstream endpoints', async () => {
  const seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); return OK([]); };
  await call(jsonProxy, '/x', { route: 'search', q: ' naruto ' }, H('203.0.113.1'));
  await call(jsonProxy, '/x', { route: 'latest', page: '2' }, H('203.0.113.1'));
  await call(jsonProxy, '/x', { route: 'list' }, H('203.0.113.1'));
  await call(jsonProxy, '/x', { route: 'episodes', id: 'one-piece' }, H('203.0.113.1'));
  await call(jsonProxy, '/x', { route: 'stream', id: 'nonton-one-piece-episode-1' }, H('203.0.113.1'));
  assert.deepEqual(seen, [
    `${UP}/search?q=naruto`,
    `${UP}/latest?page=2`,
    `${UP}/anime?page=1`,
    `${UP}/anime/episodes?url=${encodeURIComponent('https://kuronime.sbs/anime/one-piece/')}`,
    `${UP}/stream?url=${encodeURIComponent('https://kuronime.sbs/nonton-one-piece-episode-1/')}`,
  ]);
});

test('proxy: rejects unknown routes, traversal, short search, bad page, non-episode stream id', async () => {
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  for (const [url, query] of [
    ['/api/anime/admin', { path: ['admin'] }],
    ['/api/anime/episodes/..', { path: ['episodes', '..'] }],
    ['/api/anime/episodes/a/b', { path: ['episodes', 'a', 'b'] }],
    ['/api/anime/search', { path: ['search'] }],
    ['/api/anime/search?q=a', { path: ['search'], q: 'a' }],
    ['/api/anime/episodes', { path: ['episodes'] }],
    ['/api/anime/latest?page=0', { path: ['latest'], page: '0' }],
    ['/api/anime/list?page=85', { path: ['list'], page: '85' }],
    ['/api/anime/stream/one-piece', { path: ['stream', 'one-piece'] }],
  ]) assert.equal((await call(jsonProxy, url, query, H('203.0.113.2'))).statusCode, 400, url);
});

test('proxy: 5xx is retried then surfaced as 502, never cached', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('down', { status: 503 }); };
  const res = await call(jsonProxy, '/x', { route: 'episodes', id: 'x' }, H('203.0.113.3'));
  assert.equal(calls, 2);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.upstreamStatus, 503);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('proxy: Cloudflare 530 (tunnel down) is a 502 with a readable reason', async () => {
  globalThis.fetch = async () => new Response('error code: 1033', { status: 530 });
  const res = await call(jsonProxy, '/x', { route: 'episodes', id: 'cf-down' }, H('203.0.113.4'));
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /530/);
});

test('proxy: falls through to the next upstream; host never leaks', async () => {
  const saved = process.env.ANIME_API_BASE;
  process.env.ANIME_API_BASE = 'https://a.example, https://b.example/api/v1/';
  try {
    const seen = [];
    globalThis.fetch = async (u) => { seen.push(String(u)); return String(u).startsWith('https://a.example') ? new Response('<b>x</b>', { status: 502 }) : OK(); };
    assert.equal((await call(jsonProxy, '/x', { route: 'catalog' }, H('203.0.113.5'))).statusCode, 200);
    assert.deepEqual(seen, ['https://a.example/api/v1/catalog', 'https://b.example/api/v1/catalog']);
    globalThis.fetch = async () => new Response('<b>Blocked</b>', { status: 502 });
    const res = await call(jsonProxy, '/x', { route: 'latest' }, H('203.0.113.5'));
    assert.equal(res.statusCode, 502);
    assert.equal(JSON.stringify(res.body).includes('a.example'), false);
  } finally { process.env.ANIME_API_BASE = saved; }
});

test('proxy: 502 then 200 recovers on retry', async () => {
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? new Response('x', { status: 502 }) : OK([]));
  assert.equal((await call(jsonProxy, '/x', { route: 'latest' }, H('203.0.113.6'))).statusCode, 200);
});

test('proxy: upstream 404 stays 404, 429 stays 429 without retry, bad body becomes 502', async () => {
  globalThis.fetch = async () => Response.json({ success: false, error: { code: 'NOT_FOUND', message: 'Endpoint tidak ditemukan' } }, { status: 404 });
  const nf = await call(jsonProxy, '/x', { route: 'episodes', id: 'x' }, H('203.0.113.7'));
  assert.equal(nf.statusCode, 404);
  assert.match(nf.body.error, /Endpoint tidak ditemukan/);

  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '30' } }); };
  const limited = await call(jsonProxy, '/x', { route: 'latest' }, H('203.0.113.7'));
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '30');
  assert.equal(calls, 1);

  globalThis.fetch = async () => new Response('<html>', { status: 200 });
  assert.equal((await call(jsonProxy, '/x', { route: 'catalog' }, H('203.0.113.7'))).statusCode, 502);
  globalThis.fetch = async () => Response.json({ success: false });
  assert.equal((await call(jsonProxy, '/x', { route: 'catalog' }, H('203.0.113.7'))).statusCode, 502);
});

test('proxy: stream is never cached and never served stale', async () => {
  globalThis.fetch = async () => OK({ hls: { master: 'https://cdn.example/m.m3u8' } });
  const ok = await call(jsonProxy, '/x', { route: 'stream', id: 'nonton-a-episode-1' }, H('203.0.113.8'));
  assert.match(ok.headers['cache-control'], /no-store/);
  globalThis.fetch = async () => new Response('x', { status: 503 });
  assert.equal((await call(jsonProxy, '/x', { route: 'stream', id: 'nonton-a-episode-1' }, H('203.0.113.8'))).statusCode, 502);
});

test('proxy: serves last good payload (X-Stale) when upstream later fails', async () => {
  globalThis.fetch = async () => OK({ marker: 'fresh' });
  assert.equal((await call(jsonProxy, '/x', { route: 'episodes', id: 'stale-1' }, H('203.0.113.9'))).statusCode, 200);
  globalThis.fetch = async () => new Response('x', { status: 503 });
  const res = await call(jsonProxy, '/x', { route: 'episodes', id: 'stale-1' }, H('203.0.113.9'));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-stale'], '1');
  assert.equal(res.body.data.marker, 'fresh');
  assert.equal((await call(jsonProxy, '/x', { route: 'episodes', id: 'never-seen' }, H('203.0.113.9'))).statusCode, 502);
});

test('proxy: path falls back to req.url when no query is given; ANIME_API_BASE with /api/v1 suffix works', async () => {
  let seen;
  globalThis.fetch = async (u) => { seen = String(u); return OK([]); };
  await call(jsonProxy, '/api/anime/episodes/a%20b', {}, H('203.0.113.10'));
  assert.equal(seen, `${UP}/anime/episodes?url=${encodeURIComponent('https://kuronime.sbs/anime/a%20b/')}`);
  const saved = process.env.ANIME_API_BASE;
  process.env.ANIME_API_BASE = 'https://api.example.test/api/v1';
  try {
    await call(jsonProxy, '/x', { route: 'catalog' }, H('203.0.113.10'));
    assert.equal(seen, `${UP}/catalog`);
  } finally { process.env.ANIME_API_BASE = saved; }
});

test('proxy: missing ANIME_API_BASE is a 500, not a leak', async () => {
  const saved = process.env.ANIME_API_BASE;
  delete process.env.ANIME_API_BASE;
  try {
    assert.equal((await call(jsonProxy, '/x', { route: 'catalog' }, H('203.0.113.11'))).statusCode, 500);
  } finally { process.env.ANIME_API_BASE = saved; }
});

test('health: reports each upstream', async () => {
  let seen;
  globalThis.fetch = async (u) => { seen = String(u); return new Response('{"x":1}', { status: 403, headers: { 'content-type': 'application/json', server: 'cloudflare' } }); };
  assert.equal((await call(health, '/api/health', {})).statusCode, 404);
  assert.equal((await call(health, '/api/health?token=wrong', { token: 'wrong' })).statusCode, 404);
  const res = await call(health, '/api/health?token=secret-token', { token: 'secret-token' });
  assert.equal(seen, `${UP}/health`);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.results[0].status, 403);
  assert.equal(res.body.results[0].server, 'cloudflare');
});

test('guard: cross-site and header-less requests are refused, same-origin passes', async () => {
  globalThis.fetch = async () => OK();
  const q = { route: 'catalog' };
  assert.equal((await call(jsonProxy, '/x', q, { 'sec-fetch-site': 'cross-site', host: 'hanime.test' })).statusCode, 403);
  assert.equal((await call(jsonProxy, '/x', q, { host: 'hanime.test' })).statusCode, 403);
  assert.equal((await call(jsonProxy, '/x', q, { origin: 'https://evil.example', host: 'hanime.test' })).statusCode, 403);
  assert.equal((await call(jsonProxy, '/x', q, { referer: 'https://hanime.test/x', host: 'hanime.test' })).statusCode, 200);
  assert.equal((await call(jsonProxy, '/x', q, { 'sec-fetch-site': 'none', host: 'hanime.test' })).statusCode, 200);
});

test('guard: per-IP rate limit answers 429 with Retry-After', async () => {
  globalThis.fetch = async () => OK();
  const headers = H('198.51.100.99');
  let last;
  for (let i = 0; i < 91; i++) last = await call(jsonProxy, '/x', { route: 'catalog' }, headers);
  assert.equal(last.statusCode, 429);
  assert.ok(Number(last.headers['retry-after']) >= 1);
  assert.equal((await call(jsonProxy, '/x', { route: 'catalog' }, H('198.51.100.100'))).statusCode, 200);
});

test('guard: ALLOWED_HOSTS blocks other hosts, allows listed host', async () => {
  process.env.ALLOWED_HOSTS = 'ngeanime.web.id';
  globalThis.fetch = async () => OK();
  try {
    const bad = await call(jsonProxy, '/x', { route: 'catalog' }, { 'sec-fetch-site': 'same-origin', host: 'ngeanime.vercel.app', 'x-real-ip': '203.0.113.50' });
    assert.equal(bad.statusCode, 403);
    const ok = await call(jsonProxy, '/x', { route: 'catalog' }, { 'sec-fetch-site': 'same-origin', host: 'ngeanime.web.id', 'x-real-ip': '203.0.113.51' });
    assert.equal(ok.statusCode, 200);
  } finally { delete process.env.ALLOWED_HOSTS; }
});

test('vercel.json: API rewrites, SPA fallback, and CSP allow what the HLS player needs', async () => {
  const v = JSON.parse((await import('node:fs')).readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const spa = v.rewrites.find((r) => r.destination === '/index.html');
  const re = new RegExp(`^${spa.source.replace(/\(\(\?!/, '(?!').replace(/\)\.\*\)$/, ').*')}$`);
  assert.equal(re.test('/robots.txt'), false);
  assert.equal(re.test('/sitemap.xml'), false);
  assert.equal(re.test('/anime/abc'), true);
  assert.equal(re.test('/api/anime/catalog'), false);
  assert.ok(v.rewrites.some((r) => r.source === '/api/anime/:route/:id' && r.destination === '/api/anime?route=:route&id=:id'));
  const csp = v.headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value;
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /media-src 'self' blob:/);
  assert.match(csp, /worker-src 'self' blob:/);
  assert.match(csp, /connect-src 'self' https:/);
});

test('safety: judol text is flagged, anime titles are not', async () => {
  const { isSpam } = await import('../public/js/safety.js');
  for (const bad of ['SLOT GACOR hari ini maxwin', 'Daftar situs judi online resmi', 'Bonus new member 100% deposit pulsa', 'Togel 4D hongkong'])
    assert.equal(isSpam(bad), true, bad);
  for (const ok of ['Shingeki no Kyojin: The Final Season', 'Kakegurui Season 2', 'Black Clover', 'One Piece', 'Tokyo Revengers S4: Santen Sensou-hen'])
    assert.equal(isSpam(ok), false, ok);
});

/* ---------- client (public/js/api.js) ---------- */
const clientFetch = (routes) => async (u) => {
  const url = String(u);
  for (const [needle, data] of routes) if (url.includes(needle)) return OK(data);
  throw new Error(`unexpected ${url}`);
};

test('client: franchiseKey groups seasons', async () => {
  const k = (await import('../public/js/api.js')).franchiseKey;
  assert.equal(k('Shingeki no Kyojin S3 (Episode 1 – 22) Subtitle Indonesia'), 'shingeki no kyojin');
  assert.equal(k('Shingeki no Kyojin: The Final Season – Kanketsu-hen Sub Indo'), 'shingeki no kyojin');
  assert.equal(k('Tokyo Revengers S4: Santen Sensou-hen'), 'tokyo revengers');
  assert.notEqual(k('Shingeki no Bahamut: Genesis'), k('Shingeki no Kyojin'));
});

test('client: catalog becomes home sections and A-Z directory; spam and duplicates are dropped', async () => {
  const api = await import('../public/js/api.js');
  globalThis.fetch = clientFetch([['/catalog', {
    latest: ['https://kuronime.sbs/nonton-one-piece-episode-1100-subtitle-indonesia/', 'https://kuronime.sbs/nonton-one-piece-episode-1100-subtitle-indonesia/'],
    anime: ['https://kuronime.sbs/anime/page/2/', 'https://kuronime.sbs/anime/feed/', 'https://kuronime.sbs/anime/shingeki-no-kyojin/', 'https://kuronime.sbs/anime/shingeki-no-kyojin-season-2/', 'https://kuronime.sbs/anime/situs-slot-gacor-maxwin/', 'https://kuronime.sbs/anime/86-eighty-six/'],
  }]]);
  const home = await api.getHome();
  assert.deepEqual(home.sections.map((x) => x.title), ['Episode Terbaru', 'Daftar Anime']);
  assert.deepEqual(home.sections[0].list, [{ title: 'One Piece', animeId: '', episodeId: 'nonton-one-piece-episode-1100-subtitle-indonesia', poster: null, status: 'Eps 1100' }]);
  assert.deepEqual(home.sections[1].list.map((x) => x.animeId), ['shingeki-no-kyojin', 'shingeki-no-kyojin-season-2', '86-eighty-six']);
  const dir = await api.getDirectory();
  assert.deepEqual(dir.items.map((x) => [x.animeId, x.letter]), [['shingeki-no-kyojin', 'S'], ['shingeki-no-kyojin-season-2', 'S'], ['86-eighty-six', '#']]);
  const rel = await api.getRelatedSeries('Shingeki No Kyojin', 'shingeki-no-kyojin');
  assert.deepEqual(rel.map((x) => x.animeId), ['shingeki-no-kyojin-season-2']);
});

test('client: search, episode list and stream sources', async () => {
  const api = await import('../public/js/api.js');
  globalThis.fetch = clientFetch([
    ['/search?q=naruto', ['https://kuronime.sbs/anime/naruto-shippuden/']],
    ['/episodes/naruto-shippuden', ['https://kuronime.sbs/nonton-naruto-shippuden-episode-1/', 'https://kuronime.sbs/nonton-naruto-shippuden-episode-2/']],
    ['/stream/nonton-naruto-shippuden-episode-1', { title: 'Naruto Shippuden Episode 1', anime: '1234', episodeUrl: 'https://kuronime.sbs/nonton-naruto-shippuden-episode-1/', hls: { master: 'http://cdn.example/m.m3u8' }, hlsSd: { master: 'https://cdn.example/sd.m3u8' } }],
  ]);
  assert.deepEqual((await api.searchAnime('naruto')).animeList.map((x) => x.title), ['Naruto Shippuden']);
  assert.deepEqual((await api.searchAnime('n')).animeList, []);
  const detail = await api.getAnimeDetail('naruto-shippuden');
  assert.equal(detail.title, 'Naruto Shippuden');
  assert.deepEqual(detail.episodeList.map((e) => [e.episodeId, e.title, e.number]), [
    ['nonton-naruto-shippuden-episode-1', 'Episode 1', '1'],
    ['nonton-naruto-shippuden-episode-2', 'Episode 2', '2'],
  ]);
  const ep = await api.getEpisode('nonton-naruto-shippuden-episode-1');
  assert.equal(ep.animeId, 'naruto-shippuden');
  assert.deepEqual(ep.sources, [{ title: 'HD', url: 'https://cdn.example/m.m3u8' }, { title: 'SD', url: 'https://cdn.example/sd.m3u8' }]);
});

test('client: error responses surface a readable message', async () => {
  const api = await import('../public/js/api.js');
  globalThis.fetch = async () => Response.json({ ok: false, error: 'Sumber menolak permintaan (HTTP 502)' }, { status: 502 });
  await assert.rejects(() => api.getAnimeDetail('x-fail'), /Sumber menolak permintaan/);
});
