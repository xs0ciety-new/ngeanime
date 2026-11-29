/**
 * Penyaring teks promosi judi online yang kadang terbawa dari situs sumber (judul, komentar).
 */
const SPAM = /\b(?:gacor|maxwin|togel|judi|sbobet|jackpot)\b|\bslot\s*(?:online|gacor|88|777|demo|thailand|dana)\b|\bslot\d{2,}\b|\bsitus\s+(?:slot|judi|toto|bet|togel)\b|\brtp\s*(?:live|slot)\b|\bbandar\s+(?:bola|togel|judi)\b|\bdeposit\s+(?:pulsa|dana|qris|\d)|\bbonus\s+(?:new\s+member|\d{2,3}\s*%)|\bpragmatic\s*play\b|\bcasino\s+online\b|\b(?:wd|jp)\s*(?:cepat|pasti|besar)\b/i;

/** true bila teks terlihat seperti promosi judi online. */
export function isSpam(text) {
  return SPAM.test(String(text || ''));
}
