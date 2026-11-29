import { imageSrc } from './api.js';
import { icon } from './icons.js';

export const SUPPORT_URL = 'https://t.me/xs0cietyHUB';
export const SUPPORT_HANDLE = '@xs0cietyHUB';

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (key === 'class') node.className = val;
    else if (key.startsWith('on') && typeof val === 'function') node.addEventListener(key.slice(2).toLowerCase(), val);
    else if (val === true) node.setAttribute(key, '');
    else if (val === false || val == null) continue;
    else node.setAttribute(key, String(val));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(parent) { while (parent.firstChild) parent.removeChild(parent.firstChild); }

/** <img> for a poster: proxied through /api/img, swaps to a titled placeholder if the load fails. */
export function posterImage(rawUrl, alt, { eager = false } = {}) {
  const src = imageSrc(rawUrl);
  const fallback = () => el('div', { class: 'poster-fallback', role: 'img', 'aria-label': alt || 'Poster tidak tersedia' }, (alt || '?').trim().charAt(0).toUpperCase() || '?');
  if (!src) return fallback();

  const img = el('img', { src, alt: alt || '', decoding: 'async', referrerpolicy: 'no-referrer' });
  if (!eager) img.setAttribute('loading', 'lazy');
  let retried = false;
  img.addEventListener('error', () => {
    if (!retried) {
      retried = true;
      img.src = `${src}${src.includes('&_r=') ? '' : '&_r=1'}`;
      return;
    }
    img.replaceWith(fallback());
  });
  return img;
}

export function animeCard(anime) {
  const href = anime.animeId ? `/anime/${encodeURIComponent(anime.animeId)}` : `/watch/${encodeURIComponent(anime.episodeId)}`;
  const link = el('a', { class: 'card', href, 'data-link': '' });
  const poster = el('div', { class: 'card-poster' });
  poster.append(posterImage(anime.poster, anime.title));
  if (anime.status) poster.append(el('span', { class: 'card-label' }, anime.status));
  link.append(poster, el('div', { class: 'card-body' }, el('h3', { class: 'card-title' }, anime.title)));
  return link;
}

export function skeletonGrid(count = 12) {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    frag.append(el('div', { class: 'card', 'aria-hidden': 'true' }, el('div', { class: 'skeleton skeleton-card' }), el('div', { class: 'card-body' }, el('div', { class: 'skeleton skeleton-line' }))));
  }
  return frag;
}

export function emptyState(title, message) {
  return el('div', { class: 'state' }, el('h3', { class: 'state-title' }, title), el('p', { class: 'state-msg' }, message));
}

export function errorState(title, message, onRetry) {
  const wrap = el('div', { class: 'error-state' }, el('h3', {}, title), el('p', { class: 'state-msg' }, message));
  if (onRetry) wrap.append(el('button', { type: 'button', class: 'btn btn-primary', onclick: onRetry }, 'Coba lagi'));
  return wrap;
}

export function sectionHead(title) { return el('div', { class: 'section-head' }, el('h2', {}, title)); }

/** Baris horizontal ala Netflix: judul, deretan kartu yang bisa digeser, tombol panah di desktop. */
export function rowSection(title, cards, { skeleton = false } = {}) {
  const track = el('div', { class: skeleton ? 'row' : 'row', tabindex: '-1' }, cards);
  const scrollBy = (dir) => track.scrollBy({ left: dir * Math.max(240, track.clientWidth * 0.85), behavior: 'smooth' });
  const prev = el('button', { type: 'button', class: 'row-btn row-btn-prev', 'aria-label': 'Geser ke kiri', onclick: () => scrollBy(-1) }, icon('chevron-left', { size: 28 }));
  const next = el('button', { type: 'button', class: 'row-btn row-btn-next', 'aria-label': 'Geser ke kanan', onclick: () => scrollBy(1) }, icon('chevron-right', { size: 28 }));
  return el('section', { class: 'section row-block' }, title ? sectionHead(title) : null, el('div', { class: 'row-wrap' }, prev, track, next));
}

const NOTICE_KEY = 'xs0ciety.notice.v2';

/** Satu-satunya pemberitahuan di beranda: satu baris, bisa ditutup, muncul lagi setelah 14 hari. */
export function noticeBar() {
  try {
    const at = Number(localStorage.getItem(NOTICE_KEY));
    if (at && Date.now() - at < 14 * 24 * 3600 * 1000) return null;
  } catch { /* storage diblokir: tampilkan saja */ }
  const close = el('button', { type: 'button', class: 'notice-close', 'aria-label': 'Tutup pemberitahuan' }, icon('close', { size: 16 }));
  const bar = el('aside', { class: 'notice-bar', role: 'note' },
    icon('info', { size: 16 }),
    el('p', {}, 'Katalog belum lengkap. Data diambil dari sumber pihak ketiga, jadi tidak semua anime, season, dan episode tersedia. Ada yang kurang? ',
      el('a', { href: SUPPORT_URL, target: '_blank', rel: 'noopener noreferrer' }, `Kabari ${SUPPORT_HANDLE}`), '.'),
    close);
  close.addEventListener('click', () => {
    try { localStorage.setItem(NOTICE_KEY, String(Date.now())); } catch { /* ignore */ }
    bar.remove();
  });
  return bar;
}

/**
 * Daftar anime ke bawah (grid). Hanya `rows` baris yang tampak dulu; "Lihat lebih banyak" membuka sisanya,
 * lalu memuat halaman berikutnya selama sumber masih punya. loadPage(n) -> { list, hasNext }.
 * `ready` ditolak kalau halaman pertama gagal, supaya pemanggil bisa mengganti sumber.
 */
export function catalogSection(title, loadPage, { rows = 6, prefetch = 36 } = {}) {
  let page = 0, done = false, expanded = false, busy = false;
  const cards = [];
  const grid = el('div', { class: 'grid' }, skeletonGrid(12));
  const more = el('button', { type: 'button', class: 'btn btn-more', hidden: true }, 'Lihat lebih banyak');
  const msg = el('p', { class: 'state-msg' });
  const node = el('section', { class: 'section' }, sectionHead(title), grid, el('div', { class: 'more-wrap' }, more), msg);

  const capacity = () => (getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length || 3) * rows;
  const paint = () => {
    const cap = capacity();
    cards.forEach((c, i) => { c.hidden = !expanded && i >= cap; });
    more.hidden = !((!expanded && cards.length > cap) || !done);
  };

  async function next() {
    if (busy || done) return;
    busy = true; more.disabled = true; msg.textContent = '';
    try {
      const { list, hasNext } = await loadPage(page + 1);
      if (page === 0) clear(grid);
      page += 1;
      for (const item of list) { const c = animeCard(item); cards.push(c); grid.append(c); }
      if (!hasNext || !list.length) done = true;
    } catch (err) {
      if (page === 0) throw err;
      if (err && err.status === 404) done = true; // halaman berikutnya tidak ada = daftar sudah habis
      else msg.textContent = err.message;
    } finally {
      busy = false; more.disabled = false; paint();
    }
  }

  more.addEventListener('click', async () => {
    if (!expanded && cards.length > capacity()) { expanded = true; paint(); return; }
    expanded = true;
    await next();
    paint();
  });
  new ResizeObserver(paint).observe(grid);

  const ready = (async () => { while (!done && cards.length < prefetch && page < 3) await next(); })();
  return { node, ready };
}
