'use strict';

/**
 * GET  /api/social?ep=<episodeId>&uid=<uid>  -> { ok, likes, liked, total, comments[] }
 * POST /api/social?ep=<episodeId>            body { action:'like', uid }
 *                                            body { action:'comment', uid, name?, text }
 *
 * Penyimpanan: Redis lewat REST (Upstash, atau Vercel KV yang memakai API yang sama). Vercel function tidak
 * punya disk permanen, jadi like/komentar tidak bisa disimpan di file.
 * Env: UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN   (atau KV_REST_API_URL + KV_REST_API_TOKEN)
 * Tanpa env itu endpoint membalas 503 dan UI menampilkan pesan, bagian lain situs tetap jalan.
 */

const { guard } = require('./_guard.js');

const EP_OK = /^[^\/\\\u0000-\u001f\u007f]{1,200}$/;
const UID_OK = /^[a-z0-9-]{8,64}$/i;
const MAX_COMMENTS_KEPT = 200;
const MAX_COMMENTS_SHOWN = 50;
const COMMENT_COOLDOWN_S = 20;

function config() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '').trim();
  return /^https:\/\//i.test(url) && token ? { url, token } : null;
}

async function run(cfg, commands) {
  const res = await fetch(`${cfg.url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`redis HTTP ${res.status}`);
  const out = await res.json();
  return out.map((r) => {
    if (r && r.error) throw new Error(`redis ${r.error}`);
    return r ? r.result : null;
  });
}

const SPAM = /\b(?:gacor|maxwin|togel|judi|sbobet|jackpot)\b|\bslot\s*(?:online|gacor|88|777|demo|thailand|dana)\b|\bslot\d{2,}\b|\bsitus\s+(?:slot|judi|toto|bet|togel)\b|\brtp\s*(?:live|slot)\b|\bbandar\s+(?:bola|togel|judi)\b|\bdeposit\s+(?:pulsa|dana|qris|\d)|\bbonus\s+(?:new\s+member|\d{2,3}\s*%)|\bpragmatic\s*play\b|\bcasino\s+online\b|\b(?:wd|jp)\s*(?:cepat|pasti|besar)\b/i;

function fail(res, status, error) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, error });
}

function cleanLine(s, max) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanText(s, max) {
  return String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function readBody(req) {
  const b = req.body;
  if (b && typeof b === 'object') return b;
  if (typeof b === 'string') { try { return JSON.parse(b); } catch { return null; } }
  return null;
}

function parseComments(rows) {
  const out = [];
  for (const row of rows || []) {
    try {
      const c = JSON.parse(row);
      if (c && typeof c.text === 'string') out.push({ id: c.id, name: c.name || 'Anonim', text: c.text, at: Number(c.at) || 0 });
    } catch { /* lewati baris rusak */ }
  }
  return out;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return fail(res, 405, 'Method not allowed');
  }
  if (!guard(req, res, { bucket: 'social', limit: req.method === 'POST' ? 20 : 90 })) return;

  const cfg = config();
  if (!cfg) return fail(res, 503, 'Komentar dan like belum diaktifkan di server ini.');

  const url = new URL(req.url || '/', 'http://localhost');
  const ep = String((req.query && req.query.ep) || url.searchParams.get('ep') || '');
  if (!EP_OK.test(ep) || ep === '.' || ep === '..') return fail(res, 400, 'Episode tidak valid');

  const likesKey = `ep:${ep}:likes`;
  const commentsKey = `ep:${ep}:comments`;

  try {
    if (req.method === 'GET') {
      const uid = String((req.query && req.query.uid) || url.searchParams.get('uid') || '');
      const [likes, isMember, rows, total] = await run(cfg, [
        ['SCARD', likesKey],
        ['SISMEMBER', likesKey, UID_OK.test(uid) ? uid : '-'],
        ['LRANGE', commentsKey, 0, MAX_COMMENTS_SHOWN - 1],
        ['LLEN', commentsKey],
      ]);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ok: true, likes: Number(likes) || 0, liked: isMember === 1, total: Number(total) || 0, comments: parseComments(rows) });
    }

    const body = readBody(req);
    if (!body) return fail(res, 400, 'Body harus JSON');
    const uid = String(body.uid || '');
    if (!UID_OK.test(uid)) return fail(res, 400, 'ID pengguna tidak valid');

    if (body.action === 'like') {
      const [added] = await run(cfg, [['SADD', likesKey, uid]]);
      if (added === 0) await run(cfg, [['SREM', likesKey, uid]]);
      const [likes] = await run(cfg, [['SCARD', likesKey]]);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ok: true, likes: Number(likes) || 0, liked: added === 1 });
    }

    if (body.action === 'comment') {
      const text = cleanText(body.text, 500);
      const name = cleanLine(body.name, 24) || 'Anonim';
      if (!text) return fail(res, 400, 'Komentar tidak boleh kosong');
      if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|xyz|top|ru|cc|me|io|site|click|link)\b/i.test(`${name} ${text}`)) {
        return fail(res, 400, 'Link tidak diperbolehkan di komentar');
      }
      if (SPAM.test(`${name} ${text}`)) return fail(res, 400, 'Komentar mengandung promosi yang tidak diperbolehkan');
      const [lock] = await run(cfg, [['SET', `cd:${uid}`, '1', 'NX', 'EX', COMMENT_COOLDOWN_S]]);
      if (lock === null) return fail(res, 429, `Tunggu ${COMMENT_COOLDOWN_S} detik sebelum komentar lagi.`);

      const comment = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, name, text, at: Date.now() };
      await run(cfg, [
        ['LPUSH', commentsKey, JSON.stringify(comment)],
        ['LTRIM', commentsKey, 0, MAX_COMMENTS_KEPT - 1],
      ]);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ok: true, comment });
    }

    return fail(res, 400, 'Aksi tidak dikenal');
  } catch (err) {
    console.error('[social]', String((err && err.message) || err));
    return fail(res, 502, 'Penyimpanan komentar sedang bermasalah, coba lagi nanti.');
  }
};
