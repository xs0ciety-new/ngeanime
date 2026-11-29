/**
 * Meta halaman untuk SPA: judul, deskripsi, canonical, Open Graph, dan robots diganti tiap pindah rute,
 * jadi Google (yang menjalankan JS) membaca metadata yang sesuai untuk tiap URL.
 */
export const SITE_URL = 'https://ngeanime.web.id';
export const SITE_NAME = 'KAKEMONO';
const DEFAULT_TITLE = `${SITE_NAME} \u2014 Nonton Anime Subtitle Indonesia`;
const DEFAULT_DESC = 'KAKEMONO oleh xs0cietyHUB: daftar anime ongoing dan completed, lengkap dengan daftar episode, riwayat tonton, dan koleksi pribadi.';

function ensure(selector, tag, attrs) {
  let node = document.head.querySelector(selector);
  if (!node) {
    node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    document.head.append(node);
  }
  return node;
}

const clamp = (text, max) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}\u2026` : clean;
};

/**
 * @param {{title?:string, description?:string, path?:string, noindex?:boolean}} [page]
 * Tanpa title = judul beranda. noindex untuk halaman yang tidak perlu masuk Google (hasil pencarian, koleksi, error).
 */
export function setPage({ title, description, path, noindex = false } = {}) {
  const fullTitle = title ? `${clamp(title, 70)} | ${SITE_NAME}` : DEFAULT_TITLE;
  const desc = clamp(description || DEFAULT_DESC, 158);
  const url = SITE_URL + (path ?? location.pathname);

  document.title = fullTitle;
  ensure('meta[name="description"]', 'meta', { name: 'description' }).setAttribute('content', desc);
  ensure('link[rel="canonical"]', 'link', { rel: 'canonical' }).setAttribute('href', url);
  ensure('meta[name="robots"]', 'meta', { name: 'robots' }).setAttribute('content', noindex ? 'noindex, follow' : 'index, follow, max-image-preview:large');
  ensure('meta[property="og:title"]', 'meta', { property: 'og:title' }).setAttribute('content', fullTitle);
  ensure('meta[property="og:description"]', 'meta', { property: 'og:description' }).setAttribute('content', desc);
  ensure('meta[property="og:url"]', 'meta', { property: 'og:url' }).setAttribute('content', url);
  ensure('meta[name="twitter:title"]', 'meta', { name: 'twitter:title' }).setAttribute('content', fullTitle);
  ensure('meta[name="twitter:description"]', 'meta', { name: 'twitter:description' }).setAttribute('content', desc);
}
