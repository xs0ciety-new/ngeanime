'use strict';

/**
 * Klien upstream bersama (ngeanime-api). File berawalan "_" tidak menjadi route Vercel.
 *
 * Env:
 *   ANIME_API_BASE  wajib. Satu atau beberapa base URL https (pisah koma), dicoba berurutan, mis. https://api.ngeanime.web.id.
 *                   Tanpa nilai bawaan supaya alamat itu tidak ikut bocor lewat repo. Akhiran "/api/v1" dibuang otomatis.
 *
 * fetchWithFallback mengembalikan { response, failures }; response null bila semua base gagal (5xx/timeout).
 * failures hanya untuk log server dan tidak boleh dikirim ke klien.
 */

const TIMEOUT_MS = 12000;
// 429 sengaja tidak diulang: mengulang hanya menambah beban di rate limit upstream.
const RETRY_STATUS = new Set([408, 425, 500, 502, 503, 504, 522, 523, 524, 530]);
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function bases() {
  return (process.env.ANIME_API_BASE || '')
    .split(',')
    .map((b) => b.trim().replace(/\/+$/, '').replace(/\/api\/v1$/i, ''))
    .filter((b) => /^https:\/\//i.test(b));
}

/** Alasan singkat dari body error upstream ({ error: { message } } atau teks biasa). */
async function snippet(response) {
  try {
    const text = await response.text();
    try {
      const json = JSON.parse(text);
      const message = (json.error && json.error.message) || json.message || '';
      return String(message).replace(/\s+/g, ' ').trim().slice(0, 200);
    } catch {
      return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    }
  } catch {
    return '';
  }
}

function request(url) {
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'id,en;q=0.8' };
  return fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

async function fetchWithFallback(suffix) {
  const list = bases();
  const perBase = list.length > 1 ? 1 : 2;
  const failures = [];

  for (const base of list) {
    const host = new URL(base).host;
    for (let attempt = 0; attempt < perBase; attempt++) {
      if (attempt > 0) await sleep(350);
      try {
        const response = await request(`${base}${suffix}`);
        if (response.ok || !RETRY_STATUS.has(response.status)) return { response, failures };
        failures.push({ host, status: response.status, detail: await snippet(response) });
      } catch (err) {
        failures.push({ host, status: 0, detail: err && err.name === 'TimeoutError' ? 'timeout' : String((err && err.message) || err).slice(0, 120) });
      }
    }
  }
  return { response: null, failures };
}

module.exports = { bases, fetchWithFallback, request, snippet };
