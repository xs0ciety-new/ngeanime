import { getEpisode } from './api.js';
import { el, clear, errorState } from './components.js';

const status = (text) => el('p', { class: 'player-status' }, text);
const MAX_NETWORK_RETRIES = 2;

/**
 * Memutar stream HLS dari API. hls.js (public/vendor/hls.min.js) dipakai di browser yang mendukung MSE;
 * Safari/iOS memutar HLS langsung lewat <video>.
 * Link stream dari API bertanda tangan dan bisa kedaluwarsa, jadi "Coba lagi" selalu mengambil stream baru.
 * toolsBar: tombol kualitas dan tautan ke halaman sumber. serverBar: pilihan HD / SD bila keduanya ada.
 */
export async function mountPlayer(container, episodeId, { onMeta, signal, serverBar, toolsBar } = {}) {
  clear(container);
  if (serverBar) clear(serverBar);
  if (toolsBar) clear(toolsBar);
  container.append(status('Menyiapkan sumber video…'));

  let hls = null;
  const stop = () => { if (hls) { hls.destroy(); hls = null; } };
  signal?.addEventListener('abort', stop, { once: true });

  try {
    const ep = await getEpisode(episodeId, { signal });
    if (signal?.aborted) return null;
    if (onMeta) onMeta(ep);
    if (ep.sources.length === 0) throw new Error('Episode ini tidak memuat sumber video.');

    const retry = () => mountPlayer(container, episodeId, { onMeta, signal, serverBar, toolsBar });
    const failed = (message) => {
      stop();
      if (toolsBar) clear(toolsBar);
      container.replaceChildren(errorState('Video gagal dimuat', message, retry));
    };

    const buttons = ep.sources.map((source) => {
      const btn = el('button', { type: 'button', class: 'btn server-btn' }, source.title);
      btn.addEventListener('click', () => play(source, btn));
      return btn;
    });
    if (serverBar && buttons.length > 1) serverBar.append(...buttons);

    function renderTools(levels) {
      if (!toolsBar) return;
      clear(toolsBar);
      if (levels && levels.length > 1) {
        toolsBar.append(el('span', { class: 'tools-label' }, 'Kualitas'));
        const choices = [{ label: 'Auto', index: -1 }, ...levels.map((l, index) => ({ label: l.height ? `${l.height}p` : `Level ${index + 1}`, index })).reverse()];
        const quality = choices.map((c) => {
          const btn = el('button', { type: 'button', class: c.index === -1 ? 'btn btn-primary server-btn' : 'btn server-btn' }, c.label);
          btn.addEventListener('click', () => {
            if (hls) hls.currentLevel = c.index;
            quality.forEach((b) => b.classList.toggle('btn-primary', b === btn));
          });
          return btn;
        });
        toolsBar.append(...quality);
      }
      if (ep.episodeUrl) toolsBar.append(el('a', { href: ep.episodeUrl, target: '_blank', rel: 'noopener noreferrer', class: 'btn server-btn' }, 'Buka di situs sumber'));
    }

    function play(source, btn) {
      buttons.forEach((b) => b.classList.toggle('btn-primary', b === btn));
      stop();
      const video = el('video', { controls: true, playsinline: true, preload: 'metadata' });
      container.replaceChildren(video);
      renderTools(null);

      const Hls = window.Hls;
      if (Hls && Hls.isSupported()) {
        let networkRetries = 0;
        let mediaRecovered = false;
        hls = new Hls();
        hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => renderTools(data.levels));
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < MAX_NETWORK_RETRIES) {
            networkRetries += 1;
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
            mediaRecovered = true;
            hls.recoverMediaError();
          } else {
            failed('Video tidak bisa diputar. Link stream mungkin kedaluwarsa atau server video menolak permintaan.');
          }
        });
        hls.loadSource(source.url);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.addEventListener('error', () => failed('Video tidak bisa diputar. Link stream mungkin kedaluwarsa atau server video menolak permintaan.'), { once: true });
        video.src = source.url;
      } else {
        failed('Browser ini tidak mendukung pemutaran HLS.');
      }
    }

    play(ep.sources[0], buttons[0]);
    return { episode: ep };
  } catch (err) {
    if (signal?.aborted) return null;
    clear(container);
    // 5xx dari proxy = sumber/penyedia video gagal. Episode yang baru rilis sering belum selesai diproses penyedia video.
    const message = err.status >= 500
      ? 'Video belum siap atau sumber sedang gangguan. Episode yang baru rilis sering belum selesai diproses; coba episode sebelumnya atau ulangi beberapa saat lagi.'
      : err.message;
    container.append(errorState('Gagal memuat video', message, () => mountPlayer(container, episodeId, { onMeta, signal, serverBar, toolsBar })));
    return null;
  }
}
