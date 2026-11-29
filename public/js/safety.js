/**
 * Pengaman konten: (1) daftar host yang boleh jadi iframe pemutar, (2) penyaring teks promosi judi online
 * yang kadang terbawa dari situs sumber (judul, sinopsis, komentar).
 * Daftar EMBED_HOSTS harus sama dengan `frame-src` di vercel.json (ada tes yang memeriksanya).
 */
export const EMBED_HOSTS = ['blogger.com', 'blogspot.com', 'google.com', 'googlevideo.com', 'googleusercontent.com'];

export function embedAllowed(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && EMBED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

const SPAM = /\b(?:gacor|maxwin|togel|judi|sbobet|jackpot)\b|\bslot\s*(?:online|gacor|88|777|demo|thailand|dana)\b|\bslot\d{2,}\b|\bsitus\s+(?:slot|judi|toto|bet|togel)\b|\brtp\s*(?:live|slot)\b|\bbandar\s+(?:bola|togel|judi)\b|\bdeposit\s+(?:pulsa|dana|qris|\d)|\bbonus\s+(?:new\s+member|\d{2,3}\s*%)|\bpragmatic\s*play\b|\bcasino\s+online\b|\b(?:wd|jp)\s*(?:cepat|pasti|besar)\b/i;

/** true bila teks terlihat seperti promosi judi online. */
export function isSpam(text) {
  return SPAM.test(String(text || ''));
}
