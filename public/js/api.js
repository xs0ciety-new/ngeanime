import { isSpam } from './safety.js';
const BASE_URL = '/api/anime';
const IMG_ENDPOINT = '/api/img?u=';
const REQUEST_TIMEOUT = 30000;
const CACHE_TTL = 10 * 60 * 1000;
const cache = new Map();

const STATUS_MESSAGE = {
  400: 'Permintaan tidak valid.',
  404: 'Data tidak ditemukan.',
  429: 'Terlalu banyak permintaan, tunggu sebentar.',
  502: 'Server sumber sedang menolak atau down. Coba lagi beberapa saat.',
  503: 'Layanan sedang sibuk. Coba lagi beberapa saat.',
  504: 'Server sumber terlalu lama merespons.',
};

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function requestOnce(path, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, { signal: combined, headers: { Accept: 'application/json' } });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(err.name === 'TimeoutError' ? STATUS_MESSAGE[504] : 'Tidak ada koneksi ke server.', 0);
  }

  const type = (res.headers.get('content-type') || '').toLowerCase();
  let body = null;
  if (type.includes('application/json')) {
    try { body = await res.json(); } catch { body = null; }
  }

  if (!res.ok) {
    const detail = body && typeof body.error === 'string' ? body.error : null;
    const hint = !body ? ` [HTTP ${res.status}, bukan JSON dari ${BASE_URL}${path.split('?')[0]}: route /api tidak ditemukan atau gagal di platform]` : res.status === 502 ? ' Diagnosis: buka /api/health.' : '';
    throw new ApiError(`${detail || STATUS_MESSAGE[res.status] || `Gagal memuat data (HTTP ${res.status}).`}${hint}`, res.status);
  }
  if (!body) throw new ApiError('Respons server bukan JSON. Pastikan folder /api ikut ter-deploy.', res.status);
  return body;
}

async function fetchJson(path, { signal } = {}) {
  try {
    return await requestOnce(path, signal);
  } catch (err) {
    const retryable = err instanceof ApiError && (err.status === 0 || err.status >= 500);
    if (!retryable || signal?.aborted) throw err;
    await new Promise((r) => setTimeout(r, 600));
    return requestOnce(path, signal);
  }
}

function getCached(key) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < CACHE_TTL ? hit.data : null;
}
function setCached(key, data) {
  cache.set(key, { at: Date.now(), data });
}

export function safeHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    if (u.protocol === 'http:') u.protocol = 'https:';
    return u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

/** Raw poster URL -> same-origin proxied URL. Idempotent, so old localStorage entries keep working. */
export function imageSrc(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.startsWith(IMG_ENDPOINT)) return raw;
  const safe = safeHttpsUrl(raw);
  return safe ? `${IMG_ENDPOINT}${encodeURIComponent(safe)}` : null;
}

export function sanitizeText(s, max = 500) {
  if (typeof s === 'number') s = String(s);
  if (typeof s !== 'string') return '';
  return s.replace(/\u0000/g, '').slice(0, max).trim();
}

/** Segmen path terakhir dari URL situs: "https://x/anime/slug/" -> "slug". */
function slugFromHref(href) {
  if (typeof href !== 'string') return '';
  let path = href;
  try { path = new URL(href).pathname; } catch { /* sudah berupa path */ }
  const last = path.split('/').filter(Boolean).pop() || '';
  try { return decodeURIComponent(last); } catch { return last; }
}

/** API mengirim item berupa URL string (versi lama) atau { url, title, poster }. */
const urlOf = (item) => (typeof item === 'string' ? item : item && item.url);

// Judul dan poster asli per slug anime, diisi tiap kali daftar anime dibaca. Dipakai juga untuk kartu episode.
const known = new Map();

/** "boku-no-hero-academia-season-7" -> "Boku No Hero Academia Season 7". API hanya memberi URL, jadi judul diambil dari slug. */
function titleFromSlug(slug) {
  return String(slug || '').split('-').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** Id episode "nonton-<seri>-episode-<n>[-...]" -> slug seri, atau '' bila polanya berbeda. */
function seriesSlugOf(episodeId) {
  const m = /^nonton-(.+?)-episode-\d/i.exec(String(episodeId || ''));
  return m ? m[1] : '';
}

function slugEpisodeNumber(slug) {
  const m = /(?:^|-)episode-(\d+)/i.exec(String(slug || ''));
  return m ? String(parseInt(m[1], 10)) : null;
}

/** "… Episode 04 Subtitle Indonesia" -> "04"; null bila judul tidak memuat nomor. */
export function episodeNumber(title) {
  const m = /(?:episode|eps?)\.?\s*(\d+(?:\.\d+)?)/i.exec(String(title || ''));
  return m ? m[1] : null;
}

// Katalog API kadang memuat tautan non-anime dari situs sumber (/anime/page/2/, /anime/feed/).
const NOT_ANIME = new Set(['page', 'feed']);

function normAnimeUrl(item) {
  const url = urlOf(item);
  const animeId = slugFromHref(url);
  if (!animeId || NOT_ANIME.has(animeId) || /\/anime\/page\//.test(String(url))) return null;
  const title = sanitizeText(item && item.title, 200) || titleFromSlug(animeId);
  if (isSpam(title)) return null;
  const poster = safeHttpsUrl(item && item.poster);
  if (poster || !known.has(animeId)) known.set(animeId, { title, poster });
  return { title, animeId, episodeId: '', poster: known.get(animeId).poster, status: null };
}

function normEpisodeCard(item) {
  const episodeId = slugFromHref(urlOf(item));
  const series = seriesSlugOf(episodeId) || episodeId.replace(/^nonton-/, '');
  const info = known.get(series);
  const title = (info && info.title) || titleFromSlug(series);
  if (!episodeId || isSpam(title)) return null;
  const number = slugEpisodeNumber(episodeId);
  return { title, animeId: '', episodeId, poster: info ? info.poster : null, status: number ? `Eps ${number}` : null };
}

const listOf = (value) => (Array.isArray(value) ? value : []);
function normList(urls, norm) {
  const seen = new Set();
  const out = [];
  for (const url of listOf(urls)) {
    const item = norm(url);
    const key = item && (item.animeId || item.episodeId);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Upstream membungkus hasil sebagai { success, data }. */
function dataOf(json, message) {
  if (!json || json.success !== true || json.data == null) throw new ApiError(message, 502);
  return json.data;
}

function normEpisodeItem(url, i) {
  const episodeId = slugFromHref(url);
  const number = slugEpisodeNumber(episodeId);
  return { episodeId, title: number ? `Episode ${number}` : titleFromSlug(episodeId.replace(/^nonton-/, '')) || `Eps ${i + 1}`, number };
}

export async function getHome({ signal } = {}) {
  const hit = getCached('home');
  if (hit) return hit;
  const d = dataOf(await fetchJson('/catalog', { signal }), 'Beranda tidak tersedia');
  const animeList = normList(d.anime, normAnimeUrl); // lebih dulu: mengisi judul/poster untuk kartu episode
  const sections = [
    { title: 'Episode Terbaru', list: normList(d.latest, normEpisodeCard) },
    { title: 'Daftar Anime', list: animeList },
  ].filter((section) => section.list.length > 0);
  const res = { sections };
  if (sections.length) setCached('home', res);
  return res;
}

export async function searchAnime(q, { signal } = {}) {
  q = sanitizeText(q, 60);
  if (q.length < 2) return { animeList: [] };
  const hit = getCached(`s:${q}`);
  if (hit) return hit;
  const data = dataOf(await fetchJson(`/search?q=${encodeURIComponent(q)}`, { signal }), 'Gagal mencari');
  const res = { animeList: normList(data, normAnimeUrl) };
  setCached(`s:${q}`, res);
  return res;
}

export async function getAnimeDetail(id, { signal } = {}) {
  const hit = getCached(`a:${id}`);
  if (hit) return hit;
  const data = dataOf(await fetchJson(`/episodes/${encodeURIComponent(id)}`, { signal }), 'Detail tidak tersedia');
  const episodeList = listOf(data).map(normEpisodeItem).filter((e) => e.episodeId);
  const info = known.get(id);
  const res = { title: (info && info.title) || titleFromSlug(id), poster: info ? info.poster : null, synopsis: '', info: { status: '', skor: '' }, episodeList };
  if (episodeList.length) setCached(`a:${id}`, res);
  return res;
}

export async function getEpisode(id, { signal } = {}) {
  const d = dataOf(await fetchJson(`/stream/${encodeURIComponent(id)}`, { signal }), 'Episode tidak tersedia');
  const sources = [];
  const hd = safeHttpsUrl(d.hls && d.hls.master);
  const sd = safeHttpsUrl(d.hlsSd && d.hlsSd.master);
  if (hd) sources.push({ title: 'HD', url: hd });
  if (sd && sd !== hd) sources.push({ title: 'SD', url: sd });

  // Slug seri diambil dari pola id episode; nilai "anime" dari API hanya dipakai bila berbentuk slug dan bukan angka.
  const apiSeries = typeof d.anime === 'string' && /^[a-z][a-z0-9-]*$/.test(d.anime) ? d.anime : '';
  const animeId = seriesSlugOf(id) || apiSeries;
  return {
    title: sanitizeText(d.title, 200),
    seriesName: (known.get(animeId) && known.get(animeId).title) || titleFromSlug(animeId),
    animeId,
    episodeUrl: safeHttpsUrl(d.episodeUrl),
    sources,
  };
}

/**
 * Kunci waralaba: judul tanpa penanda season/part/OVA/sub, supaya semua season satu seri bernilai sama.
 * "Shingeki no Kyojin S3 (Episode 1 - 22) Subtitle Indonesia" dan "Shingeki no Kyojin: The Final Season" -> "shingeki no kyojin".
 */
export function franchiseKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\s[-\u2013\u2014]\s.*$|[:\uff1a].*$/, '')
    .replace(/\bsub(?:title)?\s+indo(?:nesia)?\b|\b(?:season|musim)\s*\d+\b|\bs\d+\b|\b\d+(?:st|nd|rd|th)\s+season\b|\b(?:part|cour)\s*\d+\b|\b(?:the\s+)?final\s+season\b|\b(?:ii|iii|iv)\b|\b(?:movie|ova|ona|special|bd|batch)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Semua anime yang sudah dikumpulkan katalog API (A-Z), satu permintaan. Bentuk: { items: [{ animeId, title, letter }] }. */
export async function getDirectory({ signal } = {}) {
  const hit = getCached('dir');
  if (hit) return hit;
  const d = dataOf(await fetchJson('/catalog', { signal }), 'Daftar anime tidak tersedia');
  const items = normList(d.anime, normAnimeUrl).map((a) => {
    const first = a.title.charAt(0).toUpperCase();
    return { animeId: a.animeId, title: a.title, poster: a.poster, letter: /[A-Z]/.test(first) ? first : '#' };
  });
  if (!items.length) throw new ApiError('Katalog anime masih kosong, coba lagi sebentar lagi.', 404);
  const res = { items };
  setCached('dir', res);
  return res;
}

/** Season / seri lain dari waralaba yang sama: dari daftar katalog, dilengkapi hasil pencarian pada nama dasar judul. */
export async function getRelatedSeries(title, id, { signal } = {}) {
  const key = franchiseKey(title);
  if (key.length < 3) return [];
  let items = [];
  try {
    const dir = await getDirectory({ signal });
    items = dir.items.filter((x) => x.animeId !== id && franchiseKey(x.title) === key).map((x) => ({ title: x.title, animeId: x.animeId, episodeId: '', poster: x.poster, status: null }));
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  try {
    const res = await searchAnime(key.split(' ').slice(0, 4).join(' '), { signal });
    for (const a of res.animeList) {
      if (a.animeId !== id && franchiseKey(a.title) === key && !items.some((x) => x.animeId === a.animeId)) items.push(a);
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  return items.sort((a, b) => a.title.localeCompare(b.title, 'id', { numeric: true })).slice(0, 30);
}

// Judul Inggris -> judul yang dipakai situs sumber (umumnya romaji). Pencarian dijalankan untuk keduanya lalu digabung.
const ALIASES = [
  ['attack on titan', 'shingeki no kyojin'],
  ['demon slayer', 'kimetsu no yaiba'],
  ['my hero academia', 'boku no hero academia'],
  ['fullmetal alchemist', 'hagane no renkinjutsushi'],
  ['promised neverland', 'yakusoku no neverland'],
  ['your name', 'kimi no na wa'],
  ['spirited away', 'sen to chihiro'],
  ['frieren', 'sousou no frieren'],
  ['kaguya', 'kaguya-sama'],
  ['seven deadly sins', 'nanatsu no taizai'],
  ['solo leveling', 'ore dake level up na ken'],
  ['reincarnated as a slime', 'tensei shitara slime'],
  ['shield hero', 'tate no yuusha no nariagari'],
  ['classroom of the elite', 'youkoso jitsuryoku'],
  ['haikyuu', 'haikyu'],
];

/** Search dengan alias judul; 404 "tidak ada hasil" dari sumber dianggap daftar kosong, bukan error. */
export async function searchWithAliases(q, { signal } = {}) {
  const lower = String(q).toLowerCase();
  const queries = [...new Set([q, ...ALIASES.filter(([k]) => lower.includes(k)).map(([, v]) => v)])];
  const results = await Promise.allSettled(queries.map((x) => searchAnime(x, { signal })));
  const seen = new Set();
  const animeList = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const a of r.value.animeList) {
      const key = a.animeId || a.episodeId;
      if (!seen.has(key)) { seen.add(key); animeList.push(a); }
    }
  }
  if (!animeList.length) {
    const hard = results.find((r) => r.status === 'rejected' && r.reason?.status !== 404);
    if (hard) throw hard.reason;
  }
  return { animeList };
}

/** Satu halaman daftar ("latest" = episode terbaru, "list" = anime) dengan penanda masih ada halaman berikutnya. */
export async function getListPage(kind, page, { signal } = {}) {
  const key = `l:${kind}:${page}`;
  const hit = getCached(key);
  if (hit) return hit;
  const data = dataOf(await fetchJson(`/${kind}?page=${page}`, { signal }), 'Daftar tidak tersedia');
  const list = normList(data, kind === 'latest' ? normEpisodeCard : normAnimeUrl);
  const res = { list, hasNext: list.length > 0 };
  if (list.length) setCached(key, res);
  return res;
}
