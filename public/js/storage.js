const KEY = 'xs0ciety.collection.v1';
const HISTORY_KEY = 'xs0ciety.history.v1';
const UID_KEY = 'xs0ciety.uid.v1';

/* ---------- Koleksi ---------- */

export function loadCollection() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(x => x && x.animeId && x.title) : [];
  } catch { return []; }
}

export function addToCollection(item) {
  const items = loadCollection();
  if (items.some(x => x.animeId === item.animeId)) return items;
  const next = [item, ...items].slice(0, 200);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function removeFromCollection(animeId) {
  const next = loadCollection().filter(x => x.animeId !== animeId);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function isInCollection(animeId) {
  return loadCollection().some(x => x.animeId === animeId);
}

/* ---------- Riwayat tonton ----------
 * Satu entri per anime: episode terakhir yang dibuka + daftar semua episode yang pernah dibuka.
 * Disimpan terurut dari yang terbaru. Hanya di perangkat ini (localStorage).
 * entry = { animeId, title, poster, lastEpisodeId, lastEpisodeLabel, updatedAt, watched: [episodeId] }
 */

const MAX_ANIME = 100;
const MAX_WATCHED = 1000;

function readHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(x => x && typeof x.animeId === 'string' && typeof x.lastEpisodeId === 'string' && Array.isArray(x.watched));
  } catch {
    try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
    return [];
  }
}

function writeHistory(list) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch { /* storage penuh / diblokir */ }
}

export function loadHistory() {
  return readHistory().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function getProgress(animeId) {
  return readHistory().find(x => x.animeId === animeId) || null;
}

export function getWatchedSet(animeId) {
  const hit = getProgress(animeId);
  return new Set(hit ? hit.watched : []);
}

export function recordWatch({ animeId, title, poster, episodeId, episodeLabel }) {
  if (!animeId || !episodeId) return;
  const list = readHistory();
  const old = list.find(x => x.animeId === animeId);
  const watched = old ? old.watched.filter(id => id !== episodeId) : [];
  watched.push(episodeId);
  const entry = {
    animeId,
    title: title || old?.title || animeId,
    poster: poster || old?.poster || null,
    lastEpisodeId: episodeId,
    lastEpisodeLabel: episodeLabel || old?.lastEpisodeLabel || '',
    updatedAt: Date.now(),
    watched: watched.slice(-MAX_WATCHED),
  };
  writeHistory([entry, ...list.filter(x => x.animeId !== animeId)].slice(0, MAX_ANIME));
}

export function removeHistory(animeId) {
  writeHistory(readHistory().filter(x => x.animeId !== animeId));
}

/* ID anonim per browser, dipakai untuk membatasi 1 like per perangkat. Bukan akun, bukan rahasia. */
export function userId() {
  try {
    let id = localStorage.getItem(UID_KEY);
    if (!id || !/^[a-z0-9-]{8,64}$/i.test(id)) {
      id = (crypto.randomUUID && crypto.randomUUID()) || `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
      localStorage.setItem(UID_KEY, id);
    }
    return id;
  } catch { return `t${Math.random().toString(36).slice(2, 14)}`; }
}
