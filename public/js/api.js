import { isSpam } from './safety.js';
const BASE_URL = '/api/otakudesu';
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

function pickList(value, ...keys) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    for (const k of keys) if (Array.isArray(value[k])) return value[k];
  }
  return [];
}

/** Last path segment of a site URL or API path: "https://x/y/slug/" -> "slug". */
function slugFromHref(href) {
  if (typeof href !== 'string') return '';
  let path = href;
  try { path = new URL(href).pathname; } catch { /* already a path */ }
  const parts = path.split('/').filter(Boolean);
  return parts.length ? decodeURIComponent(parts[parts.length - 1]) : '';
}

/** "Black Clover\t\t\tBlack Clover Episode 170" -> "Black Clover" */
function firstLine(text) { return sanitizeText(String(text ?? '').split(/\t+|\s{3,}/)[0], 200); }

/**
 * Accepts both source shapes:
 *  - series items  { title, animeId, poster, status }                       (otakudesu)
 *  - episode items { title, seriesName, episode, href, poster, status }     (oploverz home: no animeId, href is a site URL)
 */
/** "Status : Completed" / "Rating : 8.6" -> "Completed" / "8.6" (otakudesu menaruh label di dalam nilainya). */
function cleanLabel(value, max = 60) {
  return sanitizeText(value, max).replace(/^\s*(?:status|rating|skor|score)\s*:\s*/i, '').trim();
}

function normAnime(raw) {
  if (!raw || !raw.title) return null;
  // Kartu seri (search/popular oploverz) membawa href "/anime/<slug>/" dan/atau slug: itu halaman seri, bukan episode.
  const href = typeof raw.href === 'string' ? raw.href : '';
  const animeId = sanitizeText(raw.animeId, 200) || sanitizeText(raw.slug, 200) || (/\/anime\//.test(href) ? slugFromHref(href) : '');
  const episodeId = !animeId ? sanitizeText(raw.episodeId, 200) || slugFromHref(href) : '';
  if (!animeId && !episodeId) return null;
  const name = firstLine(raw.seriesName) || sanitizeText(raw.title, 200);
  if (isSpam(name) || isSpam(raw.title)) return null; // promosi judi yang terbawa dari situs sumber
  return {
    title: animeId ? sanitizeText(raw.title, 200) : name,
    animeId,
    episodeId,
    poster: safeHttpsUrl(raw.poster),
    status: cleanLabel(raw.episode) || cleanLabel(raw.status) || null,
  };
}
function normList(list) { return Array.isArray(list) ? list.map(normAnime).filter(Boolean) : []; }

function assertOk(json, message) {
  const code = json?.statusCode ?? 200;
  if (code !== 200 || !json?.data) throw new ApiError(message, code);
}

function normServers(server) {
  const flat = [];
  const push = (s, quality) => {
    const serverId = sanitizeText(s?.serverId, 300);
    if (!serverId) return;
    const name = sanitizeText(s.title, 60) || 'Server';
    flat.push({ serverId, title: quality ? `${name} ${quality}` : name });
  };
  if (Array.isArray(server)) server.forEach((s) => push(s, ''));
  else if (server && Array.isArray(server.qualities)) {
    server.qualities.forEach((q) => pickList(q.serverList).forEach((s) => push(s, sanitizeText(q.title, 20))));
  }
  return flat;
}


const STREAM_PATH = /embed|stream|player|iframe|server|mirror|video|source/i;
const NOT_STREAM_PATH = /download|batch|image|poster|thumb|cover|banner|avatar|logo|next|prev|navigation|series|episodes$/i;
const NOT_STREAM_FILE = /\.(jpe?g|png|gif|webp|svg|avif|ico|css|js|zip|rar|7z|torrent)(\?|$)/i;

/**
 * Source-agnostic fallback: collect https URLs that sit under keys that look like a player
 * (embedUrl, player.servers[], streams[], defaultStreamingUrl ...) so unknown response shapes still play.
 * Each URL is labelled with the nearest name/title/server/quality string of its parent object.
 */
export function collectStreams(root, max = 12) {
  const found = [];
  const seen = new Set();

  const labelOf = (obj) => {
    for (const k of ['name', 'title', 'server', 'serverName', 'label', 'quality']) {
      if (typeof obj[k] === 'string' && obj[k].trim() && obj[k].length <= 40) return sanitizeText(obj[k], 40);
    }
    return '';
  };

  const walk = (node, path, label, depth) => {
    if (found.length >= max || depth > 8 || node == null) return;
    if (typeof node === 'string') {
      const url = safeHttpsUrl(node);
      const keys = path.join('.');
      if (!url || seen.has(url) || !STREAM_PATH.test(keys) || NOT_STREAM_PATH.test(keys) || NOT_STREAM_FILE.test(url)) return;
      seen.add(url);
      found.push({ url, title: label || `Server ${found.length + 1}` });
      return;
    }
    if (Array.isArray(node)) return node.forEach((child, i) => walk(child, [...path, String(i)], label, depth + 1));
    if (typeof node === 'object') {
      const own = depth === 0 ? '' : labelOf(node) || label;
      for (const [key, value] of Object.entries(node)) walk(value, [...path, key], own, depth + 1);
    }
  };

  walk(root, [], '', 0);
  return found;
}

/** Top-level key outline of a response, shown when the shape is unknown so it can be reported. */
function outline(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 1) return '';
  const keys = Array.isArray(value) ? [] : Object.keys(value).slice(0, 14);
  return keys.map((k) => (value[k] && typeof value[k] === 'object' && depth < 1 ? `${k}{${outline(value[k], depth + 1)}}` : k)).join(', ');
}

function normEpisodeRef(ref) {
  const episodeId = sanitizeText(ref?.episodeId, 200) || slugFromHref(ref?.href);
  return episodeId ? { episodeId } : null;
}

/** "… Episode 04 Subtitle Indonesia" -> "04"; null when the title has no number. */
export function episodeNumber(title) {
  const m = /(?:episode|eps?)\.?\s*(\d+(?:\.\d+)?)/i.exec(String(title || ''));
  return m ? m[1] : null;
}

/** Some sources wrap the payload as data.details; merge it over data so both shapes read the same. */
function unwrap(data) {
  const inner = data && typeof data.details === 'object' && !Array.isArray(data.details) ? data.details : null;
  return inner ? { ...data, ...inner } : data;
}

function pickEpisodes(d) {
  for (const key of ['episodeList', 'episodes', 'episode_list', 'listEpisode', 'chapters']) {
    if (Array.isArray(d[key])) return d[key];
  }
  // Nama field tidak dikenal: ambil array objek pertama yang itemnya mirip episode (punya id/slug/href "episode").
  for (const value of Object.values(d)) {
    if (Array.isArray(value) && value.length && value.every((v) => v && typeof v === 'object')
      && value.some((v) => /episode|eps/i.test(String(v.episodeId ?? v.slug ?? v.href ?? v.url ?? v.title ?? '')))) return value;
  }
  return [];
}

function normEpisodeItem(e, i) {
  const episodeId = sanitizeText(e?.episodeId ?? e?.slug ?? e?.id, 200) || slugFromHref(e?.href ?? e?.url ?? e?.link);
  const raw = sanitizeText(e?.title ?? e?.name, 200);
  const num = typeof e?.episode === 'string' || typeof e?.episode === 'number' ? sanitizeText(e.episode, 20) : '';
  const numeric = /^\d+(?:\.\d+)?$/.test(num) ? num : null;
  const title = numeric && !episodeNumber(raw) ? `Episode ${numeric}${raw ? ` - ${raw}` : ''}` : raw || num || `Eps ${i + 1}`;
  return { episodeId, title, number: episodeNumber(title) ?? numeric ?? episodeNumber(episodeId) };
}

export async function getHome({ signal } = {}) {
  const hit = getCached('home');
  if (hit) return hit;
  const json = await fetchJson('/home', { signal });
  assertOk(json, 'Beranda tidak tersedia');
  const d = json.data;
  const sections = [
    { title: 'Sedang Tayang', list: normList(pickList(d.ongoing, 'animeList')) },
    { title: 'Selesai', list: normList(pickList(d.complete ?? d.completed, 'animeList')) },
    { title: 'Populer Hari Ini', list: normList(pickList(d.popularToday, 'animeList')) },
    { title: 'Rilis Terbaru', list: normList(pickList(d.latestRelease, 'animeList')) },
  ].filter((section) => section.list.length > 0);
  const res = { sections };
  if (sections.length) setCached('home', res);
  return res;
}

export async function searchAnime(q, { signal } = {}) {
  q = sanitizeText(q, 60);
  if (!q) return { animeList: [] };
  const hit = getCached(`s:${q}`);
  if (hit) return hit;
  const json = await fetchJson(`/search?q=${encodeURIComponent(q)}`, { signal });
  assertOk(json, 'Gagal mencari');
  const res = { animeList: normList(pickList(json.data.animeList)) };
  setCached(`s:${q}`, res);
  return res;
}

export async function getAnimeDetail(id, { signal } = {}) {
  const hit = getCached(`a:${id}`);
  if (hit) return hit;
  if (getCached(`a404:${id}`)) throw new ApiError('Data tidak ditemukan di sumber (Not Found)', 404);
  let json;
  try {
    json = await fetchJson(`/anime/${encodeURIComponent(id)}`, { signal });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) setCached(`a404:${id}`, true);
    throw err;
  }
  assertOk(json, 'Detail tidak tersedia');
  const d = unwrap(json.data);
  const synopsis = typeof d.synopsis === 'string' ? d.synopsis : pickList(d.synopsis, 'paragraphList', 'paragraphs').join('\n\n');
  let episodeList = pickEpisodes(d).map(normEpisodeItem).filter((e) => e.episodeId);
  // Oldest first, like a normal episode grid, but only when every episode has a number to sort on.
  if (episodeList.length > 1 && episodeList.every((e) => e.number !== null)) {
    episodeList = [...episodeList].sort((a, b) => parseFloat(a.number) - parseFloat(b.number));
  }
  const res = {
    title: sanitizeText(d.title ?? d.seriesName, 200),
    poster: safeHttpsUrl(d.poster ?? d.image),
    synopsis: sanitizeText(synopsis.split(/\n{2,}/).filter((p) => !isSpam(p)).join('\n\n'), 4000),
    info: {
      status: cleanLabel(d.info?.status ?? d.status),
      skor: sanitizeText(d.info?.skor ?? d.score, 20),
    },
    episodeList,
    shape: outline(d),
  };
  if (episodeList.length) setCached(`a:${id}`, res);
  return res;
}

export async function getEpisode(id, { signal } = {}) {
  const json = await fetchJson(`/episode/${encodeURIComponent(id)}`, { signal });
  assertOk(json, 'Episode tidak tersedia');
  const d = unwrap(json.data);
  const defaultStreamingUrl = safeHttpsUrl(d.defaultStreamingUrl ?? d.streamingUrl);
  return {
    title: sanitizeText(d.title, 200),
    seriesName: sanitizeText(d.seriesName, 200),
    animeId: sanitizeText(d.animeId ?? d.series?.animeId ?? d.seriesSlug, 200) || slugFromHref(d.seriesHref),
    defaultStreamingUrl,
    episodeList: pickEpisodes(d).map(normEpisodeItem).filter((e) => e.episodeId),
    prevEpisode: normEpisodeRef(d.prevEpisode),
    nextEpisode: normEpisodeRef(d.nextEpisode),
    server: normServers(d.server),
    streams: collectStreams(d).filter((s) => s.url !== defaultStreamingUrl),
    shape: outline(d),
  };
}

export async function getServerUrl(serverId, { signal } = {}) {
  const json = await fetchJson(`/server/${encodeURIComponent(serverId)}`, { signal });
  assertOk(json, 'Server tidak tersedia');
  const url = safeHttpsUrl(json.data.url);
  if (!url) throw new ApiError('Server tidak mengembalikan URL video.', 502);
  return url;
}

/* ---------- Daftar episode tanpa endpoint detail ----------
 * Dipakai saat /anime/{slug} di upstream 404. Slug episode oploverz berpola "<seri>-episode-<NN>-subtitle-indonesia",
 * jadi daftar bisa disusun dari pola itu, lalu diperpanjang dengan mengikuti nextEpisode satu per satu.
 */

export function parseEpisodeId(id) {
  const m = /^(.*-episode-)(\d+)(.*)$/.exec(String(id || ''));
  return m ? { prefix: m[1], num: parseInt(m[2], 10), width: m[2].length, suffix: m[3] } : null;
}

/** Episode 1..to dari pola slug (to dibatasi 300). Episode yang tidak ada akan 404 saat dibuka. */
export function buildEpisodeList(parts, to) {
  const out = [];
  for (let n = 1; n <= Math.min(to, 300); n++) {
    out.push({ episodeId: `${parts.prefix}${String(n).padStart(parts.width, '0')}${parts.suffix}`, title: `Episode ${n}`, number: String(n) });
  }
  return out;
}

/**
 * Ikuti rantai nextEpisode; onItem dipanggil per episode yang berhasil dimuat.
 * startId boleh berupa daftar kandidat id: yang pertama berhasil dimuat dipakai sebagai awal.
 */
export async function discoverEpisodes(startId, { signal, onItem, max = 40 } = {}) {
  const queue = Array.isArray(startId) ? [...startId] : [startId];
  let ep = null;
  let id = null;
  while (queue.length && !ep) {
    const candidate = queue.shift();
    try { ep = await getEpisode(candidate, { signal }); id = candidate; } catch { if (signal?.aborted) return; }
  }
  if (!ep) return;

  const seen = new Set();
  while (id && !seen.has(id) && seen.size < max) {
    seen.add(id);
    if (signal?.aborted) return;
    onItem({ episodeId: id, title: ep.title || `Episode ${seen.size}`, number: episodeNumber(ep.title) ?? episodeNumber(id) });
    id = ep.nextEpisode?.episodeId || null;
    if (!id || seen.has(id) || seen.size >= max) return;
    try { ep = await getEpisode(id, { signal }); } catch { return; }
  }
}

/** Judul/poster/status dari /search (slug harus persis sama); dipakai saat detail upstream 404. */
export async function getAnimeFallback(id, { signal } = {}) {
  const words = id.split('-').filter(Boolean);
  for (let n = Math.min(words.length, 6); n >= 1; n--) {
    let json;
    try { json = await fetchJson(`/search?q=${encodeURIComponent(words.slice(0, n).join(' '))}`, { signal }); } catch { continue; }
    const list = pickList(json?.data, 'animeList');
    const hit = list.find((x) => sanitizeText(x?.slug ?? x?.animeId, 200) === id || slugFromHref(x?.href) === id);
    if (hit) {
      return { title: sanitizeText(hit.title, 200), poster: safeHttpsUrl(hit.poster), synopsis: '', info: { status: sanitizeText(hit.status, 60), skor: '' }, episodeList: [], synthetic: true, shape: '' };
    }
  }
  return null;
}

/** Tebak pola slug episode 1 untuk sebuah seri: coba beberapa variasi umum, kembalikan pola yang episode 1-nya ada. */
export async function findFirstEpisode(slug, { signal } = {}) {
  const variants = [
    { width: 2, suffix: '-subtitle-indonesia' }, { width: 1, suffix: '-subtitle-indonesia' },
    { width: 2, suffix: '' }, { width: 1, suffix: '' },
  ];
  for (const v of variants) {
    const parts = { prefix: `${slug}-episode-`, ...v };
    try {
      await getEpisode(`${parts.prefix}${String(1).padStart(v.width, '0')}${v.suffix}`, { signal });
      return parts;
    } catch (err) {
      if (signal?.aborted) return null;
      if (err?.status === 429) return null;
    }
  }
  return null;
}

/**
 * Cek episode berurutan dari nomor `from` (4 sekaligus) sampai satu batch penuh gagal atau `max` tercapai.
 * Tidak bergantung pada nextEpisode. more=true bila berhenti karena batas/rate limit (masih mungkin ada lanjutan).
 */
export async function probeEpisodes(parts, from, { signal, onItem, max = 40, batch = 4 } = {}) {
  let n = from;
  while (n < from + max && !signal?.aborted) {
    const ids = Array.from({ length: batch }, (_, i) => `${parts.prefix}${String(n + i).padStart(parts.width, '0')}${parts.suffix}`);
    const res = await Promise.allSettled(ids.map((id) => getEpisode(id, { signal })));
    if (signal?.aborted) return { next: n, more: false };
    let any = false;
    let limited = false;
    res.forEach((r, i) => {
      if (r.status === 'fulfilled') { any = true; onItem({ episodeId: ids[i], title: `Episode ${n + i}`, number: String(n + i) }); }
      else if (r.reason?.status === 429) limited = true;
    });
    n += batch;
    if (limited) return { next: n - batch, more: true };
    if (!any) return { next: n, more: false };
  }
  return { next: n, more: true };
}

/** Season / seri lain dari franchise yang sama, lewat search pada nama dasar judul ("Shingeki no Kyojin: ..." -> "Shingeki no Kyojin"). */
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

/** Semua anime (A-Z) dari sumber, satu permintaan. Bentuk: { items: [{ animeId, title, letter }] }. */
export async function getDirectory({ signal } = {}) {
  const hit = getCached('dir');
  if (hit) return hit;
  const json = await fetchJson('/directory', { signal });
  assertOk(json, 'Daftar anime tidak tersedia');
  const d = unwrap(json.data);
  const items = [];
  const seen = new Set();
  for (const sec of Array.isArray(d.sectionList) ? d.sectionList : []) {
    const letter = (sanitizeText(sec?.letter, 4).toUpperCase() || '#').slice(0, 1);
    for (const a of pickList(sec, 'animeList')) {
      const animeId = sanitizeText(a?.slug ?? a?.animeId, 200) || slugFromHref(a?.href);
      const title = sanitizeText(a?.title, 200);
      if (!animeId || !title || seen.has(animeId) || isSpam(title)) continue;
      seen.add(animeId);
      items.push({ animeId, title, letter: /[A-Z]/.test(letter) ? letter : '#' });
    }
  }
  if (!items.length) throw new ApiError('Daftar anime kosong dari sumber', 404);
  const res = { items };
  setCached('dir', res);
  return res;
}

/** Season / seri lain dari waralaba yang sama: dari daftar A-Z (lengkap), poster dilengkapi dari pencarian. */
export async function getRelatedSeries(title, id, { signal } = {}) {
  const key = franchiseKey(title);
  if (key.length < 3) return [];
  let items = [];
  try {
    const dir = await getDirectory({ signal });
    items = dir.items.filter((x) => x.animeId !== id && franchiseKey(x.title) === key).map((x) => ({ title: x.title, animeId: x.animeId, episodeId: '', poster: null, status: null }));
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  try {
    const res = await searchAnime(key.split(' ').slice(0, 4).join(' '), { signal });
    const byId = new Map(res.animeList.filter((a) => a.animeId).map((a) => [a.animeId, a]));
    items = items.map((x) => { const hit = byId.get(x.animeId); return hit ? { ...x, poster: hit.poster, status: hit.status } : x; });
    for (const a of res.animeList) {
      if (a.animeId && a.animeId !== id && franchiseKey(a.title) === key && !items.some((x) => x.animeId === a.animeId)) items.push(a);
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

/** Satu halaman daftar anime ("ongoing" | "completed") dengan penanda masih ada halaman berikutnya. */
export async function getListPage(kind, page, { signal } = {}) {
  const key = `l:${kind}:${page}`;
  const hit = getCached(key);
  if (hit) return hit;
  const json = await fetchJson(`/${kind}${page > 1 ? `?page=${page}` : ''}`, { signal });
  assertOk(json, 'Daftar tidak tersedia');
  const list = normList(pickList(json.data, 'animeList'));
  const pg = json.pagination || {};
  const hasNext = typeof pg.hasNextPage === 'boolean' ? pg.hasNextPage : pg.totalPages ? page < pg.totalPages : list.length >= 12;
  const res = { list, hasNext };
  if (list.length) setCached(key, res);
  return res;
}
