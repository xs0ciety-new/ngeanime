'use strict';

/**
 * GET /api/anime/:route[/:id]  ->  <ANIME_API_BASE>/api/v1/...   (lihat _upstream.js)
 *
 * vercel.json menulis ulang /api/anime/:route/:id menjadi /api/anime?route=..&id=.. jadi tidak perlu nama file
 * catch-all; path juga dibaca dari req.url sebagai cadangan.
 *
 * Route klien      Upstream
 *   catalog          /catalog
 *   search?q=        /search?q=
 *   latest?page=     /latest?page=            (URL episode terbaru)
 *   list?page=       /anime?page=             (URL anime)
 *   episodes/:slug   /anime/episodes?url=     (slug anime -> URL halaman anime)
 *   stream/:id       /stream?url=             (id episode "nonton-..." -> URL halaman episode)
 *
 * Output : JSON upstream apa adanya saat 200; { ok:false, error, upstreamStatus, detail } selain itu (tanpa host upstream).
 * Error  : 400 path tidak valid, 403 lintas situs, 404 tidak ada di sumber, 429 rate limit, 500 belum dikonfigurasi, 502 upstream gagal.
 * Cache  : hanya respons sukses (CDN s-maxage). Error dan /stream tidak pernah di-cache: link stream bertanda tangan dan bisa kedaluwarsa.
 */

const { bases, fetchWithFallback, snippet } = require('./_upstream.js');
const { guard } = require('./_guard.js');

const SITE = 'https://kuronime.sbs';
const API = '/api/v1';
// route -> jumlah segmen :id yang dibutuhkan
const ROUTES = new Map([
  ['catalog', 0],
  ['search', 0],
  ['latest', 0],
  ['list', 0],
  ['episodes', 1],
  ['stream', 1],
]);
const CDN_TTL = { catalog: 120, search: 300, latest: 300, list: 600, episodes: 600 };
// Payload sukses terakhir per path (per instance hangat): dipakai (ditandai stale) bila semua upstream gagal. Bukan untuk /stream.
const LAST_GOOD = new Map();
const LAST_GOOD_MAX = 200;
const LAST_GOOD_TTL_MS = 6 * 60 * 60 * 1000;
const SEGMENT_OK = /^[^\/\\\u0000-\u001f\u007f]{1,300}$/;

function readSegments(req) {
  const query = req.query || {};
  if (query.route) return [String(query.route), ...(query.id ? [String(query.id)] : [])];

  const fromQuery = query.path;
  if (Array.isArray(fromQuery)) return fromQuery.map(String);
  if (typeof fromQuery === 'string') return fromQuery.split('/');

  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  return pathname
    .replace(/^\/api\/anime\/?/, '')
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return '';
      }
    });
}

function param(req, name) {
  const url = new URL(req.url || '/', 'http://localhost');
  return String((req.query && req.query[name]) || url.searchParams.get(name) || '');
}

function pageParam(req) {
  const page = parseInt(param(req, 'page') || '1', 10);
  return Number.isInteger(page) && page >= 1 && page <= 84 ? page : null;
}

function buildSuffix(req) {
  const segments = readSegments(req).filter((s) => s !== '');
  const route = segments[0];
  if (!ROUTES.has(route)) return null;
  if (segments.length !== 1 + ROUTES.get(route)) return null;
  if (!segments.every((s) => SEGMENT_OK.test(s) && s !== '.' && s !== '..')) return null;

  if (route === 'catalog') return { route, suffix: `${API}/catalog` };

  if (route === 'search') {
    const q = param(req, 'q').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60);
    if (q.length < 2) return null; // upstream menolak q < 2 huruf
    return { route, suffix: `${API}/search?q=${encodeURIComponent(q)}` };
  }

  if (route === 'latest' || route === 'list') {
    const page = pageParam(req);
    if (!page) return null;
    return { route, suffix: `${API}/${route === 'latest' ? 'latest' : 'anime'}?page=${page}` };
  }

  const id = segments[1];
  if (route === 'stream') {
    if (!id.startsWith('nonton-')) return null;
    return { route, suffix: `${API}/stream?url=${encodeURIComponent(`${SITE}/${encodeURIComponent(id)}/`)}` };
  }
  return { route, suffix: `${API}/anime/episodes?url=${encodeURIComponent(`${SITE}/anime/${encodeURIComponent(id)}/`)}` };
}

function fail(res, status, error, extra = {}) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, error, upstreamStatus: null, ...extra });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return fail(res, 405, 'Method not allowed');
  }

  if (!guard(req, res, { bucket: 'json', limit: 90 })) return;

  const built = buildSuffix(req);
  if (!built) return fail(res, 400, 'Path tidak valid');
  if (bases().length === 0) {
    console.error('[anime] ANIME_API_BASE is not set');
    return fail(res, 500, 'Konfigurasi server belum lengkap');
  }

  const { response: upstream, failures } = await fetchWithFallback(built.suffix);

  if (!upstream) {
    const last = failures[failures.length - 1] || {};
    console.error('[anime] all upstreams failed', built.route, JSON.stringify(failures));
    const stale = built.route === 'stream' ? null : LAST_GOOD.get(built.suffix);
    if (stale && Date.now() - stale.at < LAST_GOOD_TTL_MS) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Stale', '1');
      return res.status(200).json(stale.payload);
    }
    const reason = last.status ? `Sumber menolak permintaan (HTTP ${last.status})` : 'Server sumber tidak merespons, coba lagi sebentar lagi';
    return fail(res, 502, reason, { upstreamStatus: last.status || null, detail: last.detail || '' });
  }

  if (!upstream.ok) {
    const detail = await snippet(upstream);
    console.error('[anime] upstream status', upstream.status, built.route, detail);
    if (upstream.status === 404) {
      return fail(res, 404, `Data tidak ditemukan di sumber${detail ? ` (${detail})` : ''}`, { upstreamStatus: 404, detail });
    }
    if (upstream.status === 429) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter && /^\d{1,4}$/.test(retryAfter)) res.setHeader('Retry-After', retryAfter);
      return fail(res, 429, 'Terlalu banyak permintaan, tunggu sebentar.', { upstreamStatus: 429, detail });
    }
    return fail(res, 502, `Sumber menolak permintaan (HTTP ${upstream.status})`, { upstreamStatus: upstream.status, detail });
  }

  let payload;
  try {
    payload = JSON.parse(await upstream.text());
  } catch {
    return fail(res, 502, 'Respons sumber bukan JSON', { upstreamStatus: upstream.status });
  }
  if (!payload || payload.success !== true || payload.data == null) {
    return fail(res, 502, 'Respons sumber tidak dikenali', { upstreamStatus: upstream.status });
  }

  if (built.route === 'stream') {
    res.setHeader('Cache-Control', 'no-store, private, max-age=0');
    return res.status(200).json(payload);
  }

  if (LAST_GOOD.size >= LAST_GOOD_MAX) LAST_GOOD.delete(LAST_GOOD.keys().next().value);
  LAST_GOOD.set(built.suffix, { at: Date.now(), payload });
  res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${CDN_TTL[built.route]}, stale-while-revalidate=3600`);
  return res.status(200).json(payload);
};
