import { register, setNotFound, start, navigate } from './router.js';
import { getHome, getListPage, getDirectory, getAnimeDetail, getAnimeFallback, episodeNumber, parseEpisodeId, buildEpisodeList, findFirstEpisode, probeEpisodes, getRelatedSeries, searchWithAliases } from './api.js';
import { mountPlayer } from './player.js';
import { loadCollection, addToCollection, removeFromCollection, isInCollection, loadHistory, getProgress, getWatchedSet, recordWatch, removeHistory } from './storage.js';
import { mountSocial } from './social.js';
import { el, clear, animeCard, posterImage, skeletonGrid, emptyState, errorState, sectionHead, rowSection, noticeBar, catalogSection, SUPPORT_URL, SUPPORT_HANDLE } from './components.js';
import { setPage } from './seo.js';
import { icon } from './icons.js';

const view = document.getElementById('view');

function setActiveNav(route) {
  document.querySelectorAll('[data-route]').forEach(a => a.classList.toggle('active', a.dataset.route === route));
  document.body.classList.remove('has-hero'); // beranda menyalakannya lagi setelah hero dirender
  window.scrollTo(0, 0);
}

// Topbar transparan di atas hero, solid setelah digulir.
const topbar = document.getElementById('topbar');
const onScroll = () => topbar.classList.toggle('scrolled', window.scrollY > 24);
window.addEventListener('scroll', onScroll, { passive: true });
onScroll();

const epLabel = (title) => { const n = episodeNumber(title); return n ? `Eps ${n}` : (title || '').slice(0, 24); };

function continueSection() {
  const items = loadHistory().slice(0, 12);
  if (!items.length) return null;
  const cards = items.map((h) => {
    const wrap = el('div', { class: 'collection-card' });
    wrap.append(animeCard({ episodeId: h.lastEpisodeId, title: h.title, poster: h.poster, status: h.lastEpisodeLabel ? `Lanjut ${h.lastEpisodeLabel}` : 'Lanjut' }));
    const rm = el('button', { type: 'button', class: 'remove-btn', title: 'Hapus dari riwayat', 'aria-label': `Hapus ${h.title} dari riwayat` }, icon('close', { size: 16 }));
    rm.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      removeHistory(h.animeId);
      const section = wrap.closest('.row-block');
      wrap.remove();
      if (section && !section.querySelector('.collection-card')) section.remove();
    });
    wrap.append(rm);
    return wrap;
  });
  return rowSection('Lanjutkan Menonton', cards);
}

/** Sorotan di atas beranda: poster tajam di kanan, teks di kiri. */
function heroSection(item) {
  const href = item.animeId ? `/anime/${encodeURIComponent(item.animeId)}` : `/watch/${encodeURIComponent(item.episodeId)}`;
  const copy = el('div', { class: 'hero-copy' },
    el('h1', { class: 'hero-title' }, item.title),
    item.status ? el('p', { class: 'hero-meta' }, item.status) : null,
    el('div', { class: 'hero-actions' },
      el('a', { href, class: 'btn btn-play', 'data-link': '' }, icon('play', { size: 18 }), item.animeId ? 'Lihat' : 'Tonton'),
      el('a', { href: '/search', class: 'btn btn-info', 'data-link': '' }, icon('search', { size: 18 }), 'Cari anime')));
  const art = el('a', { class: 'hero-art', href, 'data-link': '', tabindex: '-1', 'aria-hidden': 'true' }, posterImage(item.poster, '', { eager: true }));
  return el('section', { class: 'hero', 'aria-label': 'Sorotan' }, el('div', { class: 'hero-inner' }, copy, art));
}

/* HOME */
const PAGED = [
  { title: 'Sedang Tayang', kind: 'ongoing' },
  { title: 'Selesai', kind: 'completed' },
];

register('/', async ({ signal }) => {
  setActiveNav('home');
  setPage({ path: '/' });
  clear(view);
  const container = el('div');
  view.append(container);
  container.append(el('div', { class: 'hero hero-skeleton skeleton' }), el('div', { class: 'grid' }, skeletonGrid(12)));

  try {
    const data = await getHome({ signal });
    if (signal.aborted) return;
    clear(container);
    const featured = data.sections.flatMap((x) => x.list).find((x) => x.poster);
    if (featured) { container.append(heroSection(featured)); document.body.classList.add('has-hero'); }
    else container.append(el('h1', {}, 'Beranda'));

    const bar = noticeBar();
    if (bar) container.append(bar);
    const cont = continueSection();
    if (cont) container.append(cont);

    const homeByTitle = new Map(data.sections.map((x) => [x.title, x.list]));
    const pending = [];
    for (const { title, kind } of PAGED) {
      // Sumber tanpa daftar bertahap: pakai daftar dari beranda (satu halaman). Kalau itu juga kosong, bagian ini dibuang.
      const loadPage = async (n) => {
        try { return await getListPage(kind, n, { signal }); } catch (err) {
          if (signal.aborted) throw err;
          const fallback = homeByTitle.get(title) || [];
          if (n === 1 && fallback.length) return { list: fallback, hasNext: false };
          throw err;
        }
      };
      const { node, ready } = catalogSection(title, loadPage);
      container.append(node);
      pending.push(ready.then(() => true, () => { if (!signal.aborted) node.remove(); return false; }));
    }
    for (const { title, list } of data.sections) {
      if (PAGED.some((x) => x.title === title)) continue;
      container.append(catalogSection(title, async (n) => ({ list: n === 1 ? list : [], hasNext: false })).node);
    }
    container.append(el('div', { class: 'more-wrap' }, el('a', { href: '/daftar', class: 'btn btn-more', 'data-link': '' }, 'Lihat semua anime (A\u2013Z)')));
    Promise.all(pending).then(() => {
      if (signal.aborted || container.querySelector('.grid .card:not([aria-hidden])')) return;
      container.append(errorState('Daftar anime belum bisa dimuat', `Sumber data sedang bermasalah. Coba lagi nanti atau kabari ${SUPPORT_HANDLE}.`, () => navigate('/', { replace: true })));
    });
    if (data.sections.length === 0) container.append(emptyState('Belum ada data', 'Sumber tidak mengembalikan daftar anime.'));
  } catch (err) {
    if (signal.aborted) return;
    clear(container);
    container.append(el('h1', {}, 'Beranda'), errorState('Gagal memuat beranda', err.message, () => navigate('/', { replace: true })));
  }
});

/* DAFTAR A-Z */
register('/daftar', async ({ signal }) => {
  setActiveNav('daftar');
  setPage({ title: 'Daftar Anime A\u2013Z', description: 'Daftar semua anime yang tersedia di KAKEMONO, diurutkan dari A sampai Z lengkap dengan pencarian cepat.', path: '/daftar' });
  clear(view);
  view.append(el('h1', {}, 'Daftar Anime'), el('div', { class: 'state' }, 'Memuat daftar\u2026'));

  let dir;
  try {
    dir = await getDirectory({ signal });
  } catch (err) {
    if (signal.aborted) return;
    clear(view);
    view.append(el('h1', {}, 'Daftar Anime'), errorState('Daftar lengkap belum tersedia', `${err.message} Kamu masih bisa memakai pencarian.`, () => navigate('/daftar', { replace: true })));
    return;
  }
  if (signal.aborted) return;
  clear(view);

  const letters = [...new Set(dir.items.map((x) => x.letter))].sort((a, b) => (a === '#' ? -1 : b === '#' ? 1 : a.localeCompare(b)));
  let current = letters.includes('A') ? 'A' : letters[0];
  let query = '';
  const MAX = 400;

  const input = el('input', { type: 'search', class: 'search-input', placeholder: `Cari di ${dir.items.length} anime\u2026`, 'aria-label': 'Cari judul di daftar anime' });
  const chips = el('div', { class: 'az-chips', role: 'group', 'aria-label': 'Pilih huruf' });
  const info = el('p', { class: 'state-msg az-info' });
  const list = el('ul', { class: 'az-list' });

  const render = () => {
    const q = query.trim().toLowerCase();
    const pool = q ? dir.items.filter((x) => x.title.toLowerCase().includes(q)) : dir.items.filter((x) => x.letter === current);
    clear(list);
    for (const x of pool.slice(0, MAX)) list.append(el('li', {}, el('a', { href: `/anime/${encodeURIComponent(x.animeId)}`, 'data-link': '' }, x.title)));
    info.textContent = (q ? `${pool.length} hasil untuk \u201c${query.trim()}\u201d` : `${pool.length} anime berawalan ${current}`) + (pool.length > MAX ? ` (menampilkan ${MAX} pertama, persempit pencarian)` : '');
    chips.querySelectorAll('button').forEach((b) => b.classList.toggle('active', !q && b.dataset.letter === current));
  };

  for (const l of letters) {
    const b = el('button', { type: 'button', class: 'az-chip', 'data-letter': l }, l);
    b.addEventListener('click', () => { current = l; query = ''; input.value = ''; render(); });
    chips.append(b);
  }
  let timer = 0;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { query = input.value; render(); }, 120); });

  view.append(el('h1', {}, 'Daftar Anime'), el('p', {}, `${dir.items.length} judul, termasuk tiap season sebagai entri terpisah. Buka satu judul untuk melihat season dan episodenya.`), el('div', { class: 'search-bar' }, input), chips, info, list);
  render();
});

/* SEARCH */
register('/search', async ({ search, signal: routeSignal }) => {
  setActiveNav('search');
  setPage({ title: 'Cari Anime', path: '/search', noindex: true });
  clear(view);
  view.append(el('h1', {}, 'Pencarian'));

  const bar = el('div', { class: 'search-bar' });
  const input = el('input', { type: 'search', class: 'search-input', placeholder: 'Cari judul anime…', value: search.get('q') || '' });
  bar.append(input);
  const results = el('div');
  view.append(bar, results);

  let timer = null;
  let inflight = null;
  input.addEventListener('input', () => {
    if (timer) clearTimeout(timer);
    if (inflight) inflight.abort();
    const q = input.value.trim();
    if (!q) return clear(results);

    timer = setTimeout(async () => {
      if (routeSignal.aborted) return;
      inflight = new AbortController();
      const signal = AbortSignal.any([routeSignal, inflight.signal]);
      clear(results);
      results.append(el('div', { class: 'grid' }, skeletonGrid(6)));
      try {
        const data = await searchWithAliases(q, { signal });
        if (signal.aborted) return;
        clear(results);
        if (data.animeList.length === 0) results.append(emptyState('Tidak ditemukan', `Tidak ada hasil untuk "${q}".`));
        else results.append(el('div', { class: 'grid' }, ...data.animeList.map(animeCard)));
      } catch (err) {
        if (signal.aborted) return;
        clear(results);
        results.append(errorState('Pencarian gagal', err.message, () => input.dispatchEvent(new Event('input'))));
      }
    }, 400);
  });

  if (search.get('q')) input.dispatchEvent(new Event('input'));
});

/* DETAIL */
register('/anime/:id', async ({ params, signal }) => {
  setActiveNav('');
  clear(view);
  view.append(el('div', { class: 'state' }, 'Memuat detail…'));

  try {
    let data;
    try {
      data = await getAnimeDetail(params.id, { signal });
    } catch (err) {
      // Upstream /anime/{slug} sering 404 untuk seri yang ada di /search: pakai data search + susun episode dari pola slug.
      if (err.status !== 404) throw err;
      data = await getAnimeFallback(params.id, { signal });
      if (!data) throw err;
      data.reason = err.message;
    }
    if (signal.aborted) return;
    clear(view);
    setPage({
      title: `${data.title} \u2014 Daftar Episode`,
      description: data.synopsis || `Daftar episode dan info ${data.title}.`,
      path: `/anime/${params.id}`,
    });
    const wrap = el('div', { class: 'detail' });
    
    const left = el('div', { class: 'detail-poster' });
    left.append(posterImage(data.poster, data.title, { eager: true }));
    
    const right = el('div', { class: 'detail-info' }, el('h1', {}, data.title));
    if (data.info.status) right.append(el('div', { class: 'detail-meta' }, el('span', { class: 'tag' }, data.info.status)));
    if (data.synopsis) right.append(el('p', { class: 'synopsis' }, data.synopsis));

    let inCol = isInCollection(params.id);
    const favBtn = el('button', { type: 'button', class: inCol ? 'btn' : 'btn btn-primary' }, inCol ? 'Hapus Koleksi' : 'Tambah Koleksi');
    favBtn.addEventListener('click', () => {
      if (isInCollection(params.id)) removeFromCollection(params.id);
      else addToCollection({ animeId: params.id, title: data.title, poster: data.poster });
      inCol = isInCollection(params.id);
      favBtn.textContent = inCol ? 'Hapus Koleksi' : 'Tambah Koleksi';
      favBtn.className = inCol ? 'btn' : 'btn btn-primary';
    });
    const actions = el('div', { class: 'detail-actions' });
    const progress = getProgress(params.id);
    const startBtn = el('a', { class: 'btn btn-primary', 'data-link': '' });
    const setStart = (eps) => {
      if (progress) { startBtn.href = `/watch/${encodeURIComponent(progress.lastEpisodeId)}`; startBtn.replaceChildren(icon('play', { size: 16 }), `Lanjut ${progress.lastEpisodeLabel || 'menonton'}`); }
      else if (eps.length) { startBtn.href = `/watch/${encodeURIComponent(eps[0].episodeId)}`; startBtn.replaceChildren(icon('play', { size: 16 }), 'Mulai nonton'); }
      startBtn.hidden = !startBtn.href;
    };
    setStart(data.episodeList);
    actions.append(startBtn, favBtn);
    right.append(actions);

    const watched = getWatchedSet(params.id);
    const list = el('ul', { class: 'episode-list' });
    const seenIds = new Set();
    const addEpisode = (ep) => {
      if (seenIds.has(ep.episodeId)) return;
      seenIds.add(ep.episodeId);
      const done = watched.has(ep.episodeId);
      list.append(el('li', { class: 'episode-item' }, el('a', {
        href: `/watch/${encodeURIComponent(ep.episodeId)}`, 'data-link': '', title: ep.title,
        class: done ? 'watched' : null,
      }, done ? icon('check', { size: 14 }) : null, epLabel(ep.title))));
    };
    data.episodeList.forEach(addEpisode);
    const note = el('p', { class: 'state-msg' });

    if (data.episodeList.length > 0 || data.synthetic) {
      right.append(el('h2', {}, 'Episode'), list, note);
      if (data.synthetic) {
        // Sumber tidak memberi daftar episode: tebak pola slug episode 1, lalu cek episode berurutan (tanpa nextEpisode).
        note.textContent = 'Mencari daftar episode…';
        let firstId = null;
        const onItem = (ep) => {
          addEpisode(ep);
          firstId = firstId || ep.episodeId;
          setStart([{ episodeId: firstId }]);
          note.textContent = `${seenIds.size} episode ditemukan…`;
        };
        findFirstEpisode(params.id, { signal }).then(async (parts) => {
          if (signal.aborted) return;
          if (!parts) { note.textContent = 'Sumber belum memberi daftar episode untuk anime ini.'; return; }
          const { more } = await probeEpisodes(parts, 1, { signal, onItem, max: 60 });
          if (signal.aborted) return;
          note.textContent = `${seenIds.size} episode ditemukan${more ? ' (menampilkan sebagian; buka episode terakhir untuk melihat yang lebih baru)' : ''}.`;
        });
      }
    } else {
      right.append(emptyState('Belum ada episode', `Sumber belum mencantumkan episode untuk anime ini. Struktur data dari API: ${data.shape || '(kosong)'}`));
    }

    wrap.append(left, right);
    view.append(wrap);

    // Season / seri lain dari franchise yang sama (tiap season di sumber adalah entri terpisah).
    const related = el('div', { class: 'related' });
    view.append(related);
    getRelatedSeries(data.title, params.id, { signal }).then((items) => {
      if (signal.aborted || !items.length) return;
      related.append(rowSection('Season & Seri Terkait', items.map(animeCard)));
    }).catch(() => {});
  } catch (err) {
    if (signal.aborted) return;
    clear(view);
    setPage({ title: 'Detail tidak tersedia', path: `/anime/${params.id}`, noindex: true });
    view.append(errorState('Gagal memuat detail', err.message, () => navigate(`/anime/${params.id}`, { replace: true })));
  }
});

/* WATCH */
async function fillWatchExtras({ ep, episodeId, nav, panel, signal }) {
  let detail = null;
  if (ep.animeId) {
    try { detail = await getAnimeDetail(ep.animeId, { signal }); } catch { /* upstream sering 404: pakai daftar dari pola slug */ }
  }
  if (signal.aborted) return;

  let eps = detail ? detail.episodeList : [];
  if (!eps.length && ep.episodeList?.length) eps = ep.episodeList; // daftar dari halaman episode (API terbaru)
  const parts = parseEpisodeId(episodeId);
  const synthetic = eps.length === 0 && !!parts;
  if (synthetic) eps = buildEpisodeList(parts, Math.max(parts.num, 1));

  const labelOf = () => epLabel(eps.find((e) => e.episodeId === episodeId)?.title || ep.title);
  if (ep.animeId) recordWatch({ animeId: ep.animeId, title: detail?.title || ep.seriesName || ep.title, poster: detail?.poster, episodeId, episodeLabel: labelOf() });

  const paint = () => {
    const idx = eps.findIndex((e) => e.episodeId === episodeId);
    const prevId = idx > 0 ? eps[idx - 1].episodeId : ep.prevEpisode?.episodeId;
    const nextId = idx >= 0 && idx < eps.length - 1 ? eps[idx + 1].episodeId : ep.nextEpisode?.episodeId;

    clear(nav);
    if (prevId) nav.append(el('a', { href: `/watch/${encodeURIComponent(prevId)}`, class: 'btn btn-ghost', 'data-link': '' }, icon('arrow-left', { size: 16 }), 'Sebelumnya'));
    if (ep.animeId) nav.append(el('a', { href: `/anime/${encodeURIComponent(ep.animeId)}`, class: 'btn btn-ghost', 'data-link': '' }, 'Semua episode'));
    if (nextId) nav.append(el('a', { href: `/watch/${encodeURIComponent(nextId)}`, class: 'btn btn-primary', 'data-link': '' }, 'Selanjutnya', icon('arrow-right', { size: 16 })));

    clear(panel);
    if (!eps.length) return;
    const watched = getWatchedSet(ep.animeId);
    const list = el('ul', { class: 'episode-list' });
    let currentLink = null;
    eps.forEach((e) => {
      const isCurrent = e.episodeId === episodeId;
      const done = !isCurrent && watched.has(e.episodeId);
      const a = el('a', { href: `/watch/${encodeURIComponent(e.episodeId)}`, 'data-link': '', title: e.title, class: [isCurrent ? 'current' : '', done ? 'watched' : ''].filter(Boolean).join(' ') || null, 'aria-current': isCurrent ? 'true' : null },
        done ? icon('check', { size: 14 }) : null, epLabel(e.title));
      if (isCurrent) currentLink = a;
      list.append(el('li', { class: 'episode-item' }, a));
    });
    panel.append(el('h2', {}, 'Daftar Episode'), list);
    if (currentLink) list.scrollTop = Math.max(0, currentLink.offsetTop - list.offsetTop - 8);
  };
  paint();

  // Daftar dari pola hanya sampai episode ini: cek episode berikutnya (tidak bergantung pada tombol "selanjutnya").
  if (synthetic) {
    probeEpisodes(parts, parts.num + 1, {
      signal, max: 24,
      onItem: (item) => { if (!eps.some((e) => e.episodeId === item.episodeId)) { eps = [...eps, item]; if (!signal.aborted) paint(); } },
    });
  }
}

register('/watch/:id', async ({ params, signal }) => {
  setActiveNav('');
  setPage({ title: 'Menonton', path: `/watch/${params.id}`, noindex: true });
  window.scrollTo(0, 0);
  clear(view);
  const head = el('div', { class: 'watch-head' }, el('a', { href: '/', class: 'btn btn-ghost', 'data-link': '' }, icon('arrow-left', { size: 16 }), 'Kembali'), el('h1', {}, 'Menonton'));
  const playerBox = el('div', { class: 'player-wrap' });
  const serverBar = el('div', { class: 'server-bar' });
  const toolsBar = el('div', { class: 'server-bar tools-bar' });
  const nav = el('div', { class: 'watch-nav' });
  const panel = el('section', { class: 'section episode-panel' });
  const social = el('section', { class: 'section social' });
  view.append(head, playerBox, serverBar, toolsBar, nav, panel, social);

  mountSocial(social, params.id, { signal });

  await mountPlayer(playerBox, params.id, {
    signal,
    serverBar,
    toolsBar,
    onMeta: (ep) => {
      head.replaceChildren(el('a', { href: ep.animeId ? `/anime/${encodeURIComponent(ep.animeId)}` : '/', class: 'btn btn-ghost', 'data-link': '' }, icon('arrow-left', { size: 16 }), 'Kembali'), el('h1', {}, ep.title || 'Menonton'));
      setPage({ title: ep.title || 'Menonton', description: `Tonton ${ep.title || 'episode ini'}${ep.seriesName ? ` (${ep.seriesName})` : ''}.`, path: `/watch/${params.id}` });
      fillWatchExtras({ ep, episodeId: params.id, nav, panel, signal });
    }
  });
});

/* COLLECTION */
register('/collection', async () => {
  setActiveNav('collection');
  setPage({ title: 'Koleksi', path: '/collection', noindex: true });
  clear(view);
  view.append(el('h1', {}, 'Koleksi'));
  const items = loadCollection();
  if (items.length === 0) {
    view.append(emptyState('Koleksi kosong', 'Tambahkan anime dari halaman detail.'));
    return;
  }
  const grid = el('div', { class: 'grid' });
  items.forEach(item => {
    const wrap = el('div', { class: 'collection-card' });
    wrap.append(animeCard(item));
    const rm = el('button', { type: 'button', class: 'remove-btn', title: 'Hapus', 'aria-label': `Hapus ${item.title} dari koleksi` }, icon('close', { size: 16 }));
    rm.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      removeFromCollection(item.animeId);
      wrap.remove();
      if (grid.children.length === 0) navigate('/collection', { replace: true });
    });
    wrap.append(rm);
    grid.append(wrap);
  });
  view.append(grid);
});

/* DEVELOPER */
register('/developer', async () => {
  setActiveNav('developer');
  setPage({ title: 'Developer Profile & Contact Support', description: 'Profil developer xs0cietyHUB dan kontak support lewat Telegram @xs0cietyHUB.', path: '/developer' });
  clear(view);
  const page = el('div', { class: 'dev' });

  const avatar = el('img', { class: 'avatar', src: '/img/logo-192.png', width: '96', height: '96', alt: 'Logo xs0cietyHUB' });
  avatar.addEventListener('error', () => avatar.replaceWith(el('div', { class: 'avatar-fallback' }, 'x0')), { once: true });
  page.append(el('header', { class: 'profile' }, avatar,
    el('div', {}, el('h1', {}, 'xs0cietyHUB'), el('p', { class: 'profile-sub' }, 'xs0ciety505 \u00b7 developer KAKEMONO'))));

  page.append(el('section', { class: 'dev-block' },
    el('h2', {}, 'Contact Support'),
    el('p', {}, 'Anime atau episode yang kamu cari belum ada, video tidak mau diputar, atau ketemu bug? Kirim pesan lewat Telegram.'),
    el('a', { class: 'btn btn-telegram', href: SUPPORT_URL, target: '_blank', rel: 'noopener noreferrer' }, icon('telegram', { size: 18 }), `Telegram ${SUPPORT_HANDLE}`)));

  const links = [
    { href: 'https://t.me/xs0cietyHUB', label: 'Telegram', handle: '@xs0cietyHUB', ico: 'telegram' },
    { href: 'https://www.instagram.com/xs0ciety-hub', label: 'Instagram', handle: '@xs0ciety-hub', ico: 'instagram' },
    { href: 'https://www.tiktok.com/@xprimesociety', label: 'TikTok', handle: '@xprimesociety', ico: 'tiktok' },
  ];
  const social = el('ul', { class: 'social-list' });
  links.forEach((l) => {
    social.append(el('li', {}, el('a', { href: l.href, target: '_blank', rel: 'noopener noreferrer', class: 'social-link' },
      icon(l.ico, { size: 20 }),
      el('span', { class: 'social-label' }, l.label),
      el('span', { class: 'social-handle' }, l.handle))));
  });
  page.append(el('section', { class: 'dev-block' }, el('h2', {}, 'Sosial media'), social));

  page.append(el('section', { class: 'dev-block' },
    el('h2', {}, 'Tentang katalog'),
    el('p', {}, 'Daftar anime, season, dan episode diambil otomatis dari sumber pihak ketiga, jadi belum mencakup semuanya. Sebagian judul bisa kosong atau urutannya kurang pas, dan video kadang gagal diputar. Ini bukan layanan streaming resmi.')),
    el('p', { class: 'copyright' }, '\u00a9 2026 xs0cietyHUB'));
  view.append(page);
});

setNotFound(async () => {
  setActiveNav('');
  setPage({ title: 'Halaman tidak ditemukan', noindex: true });
  clear(view);
  view.append(emptyState('404', 'Halaman tidak ditemukan.'));
});

start();