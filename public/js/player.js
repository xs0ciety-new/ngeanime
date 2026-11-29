import { getEpisode, getServerUrl, safeHttpsUrl } from './api.js';
import { el, clear, errorState } from './components.js';
import { embedAllowed } from './safety.js';

// Mode aman: tanpa allow-popups / allow-forms / allow-top-navigation, embed tidak bisa membuka tab atau mengalihkan halaman.
const SANDBOX = 'allow-scripts allow-same-origin allow-presentation';

// Host milik Google yang memang butuh akses penuh agar tombol play-nya jalan (lihat catatan di README).
// Untuk host ini mode kompatibel (tanpa sandbox) dipakai otomatis.
const COMPAT_HOSTS = /(^|\.)(blogger\.com|blogspot\.com|googlevideo\.com|googleusercontent\.com)$/i;

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function frame(src, { compat }) {
  return el('iframe', {
    src,
    title: 'Pemutar video',
    allowfullscreen: true,
    allow: 'autoplay; fullscreen; picture-in-picture; encrypted-media',
    sandbox: compat ? null : SANDBOX,
    referrerpolicy: 'strict-origin-when-cross-origin',
  });
}

const status = (text) => el('p', { class: 'player-status' }, text);

/**
 * Sumber, berurutan: stream default, URL embed yang ditemukan di payload episode, lalu id server
 * yang harus di-resolve lewat endpoint /server.
 * toolsBar: baris tombol "Mode kompatibel" + "Buka di tab baru" untuk kasus video tidak mau play.
 */
export async function mountPlayer(container, episodeId, { onMeta, signal, serverBar, toolsBar } = {}) {
  clear(container);
  if (serverBar) clear(serverBar);
  if (toolsBar) clear(toolsBar);
  container.append(status('Menyiapkan sumber video…'));

  try {
    const ep = await getEpisode(episodeId, { signal });
    if (signal?.aborted) return null;
    if (onMeta) onMeta(ep);

    // Hanya pemutar milik Google (Blogger, Drive, googlevideo) yang dipasang sebagai iframe. Pemutar pihak ketiga lain
    // sering membawa iklan judi/popup dan tidak diizinkan oleh CSP; sumber seperti itu dilewati.
    const sources = [];
    let skipped = 0;
    const add = (source) => {
      if (source.url && !embedAllowed(source.url)) { skipped += 1; return; }
      sources.push(source);
    };
    if (ep.defaultStreamingUrl) add({ title: 'Utama', url: ep.defaultStreamingUrl });
    ep.streams.forEach((s) => add({ title: s.title, url: s.url }));
    ep.server.forEach((s) => add({ title: s.title, serverId: s.serverId }));

    if (sources.length === 0) {
      throw new Error(skipped
        ? 'Server video episode ini ditolak karena bukan pemutar yang aman (bisa memuat iklan judi). Coba episode lain atau kabari support.'
        : `Episode ini tidak memuat sumber video yang dikenali. Struktur data dari API: ${ep.shape || '(kosong)'}`);
    }

    const buttons = sources.map((source) => {
      const btn = el('button', { type: 'button', class: 'btn server-btn' }, source.title);
      btn.addEventListener('click', () => play(source, btn));
      return btn;
    });
    const markActive = (btn) => buttons.forEach((b) => b.classList.toggle('btn-primary', b === btn));
    if (serverBar && buttons.length > 1) serverBar.append(...buttons);

    let current = null; // { url, compat }

    function renderTools() {
      if (!toolsBar) return;
      clear(toolsBar);
      if (!current) return;
      const compatBtn = el('button', { type: 'button', class: current.compat ? 'btn btn-primary server-btn' : 'btn server-btn' }, `Mode kompatibel: ${current.compat ? 'ON' : 'OFF'}`);
      compatBtn.addEventListener('click', () => {
        current = { ...current, compat: !current.compat };
        container.replaceChildren(frame(current.url, current));
        renderTools();
      });
      const open = safeHttpsUrl(current.url);
      toolsBar.append(el('span', { class: 'tools-label' }, 'Video tidak jalan?'), compatBtn);
      if (open) toolsBar.append(el('a', { href: open, target: '_blank', rel: 'noopener noreferrer', class: 'btn server-btn' }, 'Buka di tab baru'));
    }

    function show(url) {
      current = { url, compat: COMPAT_HOSTS.test(hostOf(url)) };
      container.replaceChildren(frame(url, current));
      renderTools();
    }

    async function play(source, btn) {
      markActive(btn);
      if (source.url) {
        show(source.url);
        return true;
      }
      container.replaceChildren(status(`Memuat ${source.title}…`));
      try {
        const url = await getServerUrl(source.serverId, { signal });
        if (signal?.aborted) return false;
        if (!embedAllowed(url)) throw new Error('Server ini ditolak karena bukan pemutar yang aman.');
        show(url);
        return true;
      } catch (err) {
        if (signal?.aborted) return false;
        container.replaceChildren(errorState('Server ini gagal dimuat', `${err.message} Coba server lain.`, () => play(source, btn)));
        return false;
      }
    }

    // Jalan terus ke sumber berikutnya sampai ada yang bisa di-embed.
    for (let i = 0; i < sources.length; i++) {
      if (await play(sources[i], buttons[i])) return { episode: ep };
      if (signal?.aborted) return null;
    }
    throw new Error('Semua server untuk episode ini gagal dimuat.');
  } catch (err) {
    if (signal?.aborted) return null;
    clear(container);
    container.append(errorState('Gagal memuat video', err.message, () => mountPlayer(container, episodeId, { onMeta, signal, serverBar, toolsBar })));
    return null;
  }
}
