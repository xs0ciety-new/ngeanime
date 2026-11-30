import { getEpisode } from './api.js';
import { el, clear, errorState } from './components.js';
import { icon } from './icons.js';

const SEEK_RANGE = 1000;
const SKIP_SECONDS = 10;
const HIDE_AFTER_MS = 3000;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const NETWORK_RETRIES = 2;

/** 83 -> "1:23", 3725 -> "1:02:05". Nilai tidak valid (NaN, Infinity, negatif) menjadi "0:00". */
export function clock(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const status = (text) => el('p', { class: 'player-status' }, text);

function iconButton(label, name, size = 22) {
  return el('button', { type: 'button', class: 'pl-btn', 'aria-label': label, title: label }, icon(name, { size }));
}

function setIcon(button, label, name, size = 22) {
  button.setAttribute('aria-label', label);
  button.title = label;
  button.replaceChildren(icon(name, { size }));
}

/**
 * Pemutar HLS dengan kontrol sendiri. hls.js (public/vendor/hls.min.js) dipakai di browser dengan MSE;
 * Safari/iOS memutar HLS langsung. Bila sumber gagal diputar, pemutar pindah otomatis ke sumber berikutnya
 * (HD -> SD) dan melanjutkan dari posisi terakhir; onFail dipanggil hanya setelah semua sumber gagal.
 */
function createPlayer(sources, { onFail }) {
  const video = el('video', { class: 'pl-video', playsinline: true, preload: 'metadata' });
  const spinner = el('div', { class: 'pl-spin' });
  const big = el('button', { type: 'button', class: 'pl-big', 'aria-label': 'Putar', title: 'Putar' }, icon('play', { size: 30 }));
  const note = el('div', { class: 'pl-note', role: 'status' });
  const seek = el('input', { type: 'range', class: 'pl-range pl-seek', min: 0, max: SEEK_RANGE, step: 1, value: 0, 'aria-label': 'Posisi video' });
  const playBtn = iconButton('Putar', 'play');
  const backBtn = iconButton(`Mundur ${SKIP_SECONDS} detik`, 'rewind');
  const forwardBtn = iconButton(`Maju ${SKIP_SECONDS} detik`, 'forward');
  const time = el('span', { class: 'pl-time' }, '0:00 / 0:00');
  const muteBtn = iconButton('Senyapkan', 'volume');
  muteBtn.classList.add('pl-mute');
  const volume = el('input', { type: 'range', class: 'pl-range pl-vol', min: 0, max: 1, step: 0.05, value: 1, 'aria-label': 'Volume' });
  const settingsBtn = iconButton('Pengaturan', 'settings');
  const fullscreenBtn = iconButton('Layar penuh', 'fullscreen');
  const menu = el('div', { class: 'pl-menu', role: 'menu', hidden: true });
  const bar = el('div', { class: 'pl-bar' },
    seek,
    el('div', { class: 'pl-row' }, playBtn, backBtn, forwardBtn, time, el('span', { class: 'pl-grow' }), muteBtn, volume, settingsBtn, fullscreenBtn));
  const root = el('div', { class: 'pl is-paused show', tabindex: '0' }, video, spinner, big, note, bar, menu);

  let hls = null;
  let current = 0;
  let level = -1;
  let levels = [];
  let resume = null;
  let scrubbing = false;
  let shownBefore = false;
  let hideTimer = 0;
  let noteTimer = 0;
  let destroyed = false;
  const cleanups = [];

  const hasHover = () => typeof matchMedia === 'function' && matchMedia('(hover: hover)').matches;

  function flash(text) {
    note.textContent = text;
    note.classList.add('on');
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => note.classList.remove('on'), 2500);
  }

  function reveal() {
    root.classList.add('show');
    clearTimeout(hideTimer);
    if (!video.paused && menu.hidden) hideTimer = setTimeout(() => root.classList.remove('show'), HIDE_AFTER_MS);
  }

  function togglePlay() {
    if (video.paused) {
      const started = video.play();
      if (started && started.catch) started.catch(() => {});
    } else video.pause();
  }

  const skip = (seconds) => {
    if (Number.isFinite(video.duration)) video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + seconds));
  };

  /* ---------- menu pengaturan ---------- */
  function option(label, checked, onPick) {
    const row = el('button', { type: 'button', class: 'pl-opt', role: 'menuitemradio', 'aria-checked': String(checked) }, el('span', {}, label), checked ? icon('check', { size: 16 }) : null);
    row.addEventListener('click', onPick);
    return row;
  }

  function renderMenu() {
    const parts = [];
    if (levels.length > 1) {
      parts.push(el('h3', {}, 'Kualitas'), option('Auto', level === -1, () => setLevel(-1)));
      for (const l of [...levels].sort((a, b) => b.height - a.height)) {
        parts.push(option(l.height ? `${l.height}p` : `Level ${l.index + 1}`, level === l.index, () => setLevel(l.index)));
      }
    }
    if (sources.length > 1) {
      parts.push(el('h3', {}, 'Server'));
      sources.forEach((source, i) => parts.push(option(source.title, i === current, () => {
        closeMenu();
        if (i !== current) load(i, { at: video.currentTime, play: !video.paused });
      })));
    }
    parts.push(el('h3', {}, 'Kecepatan'));
    for (const rate of SPEEDS) parts.push(option(rate === 1 ? 'Normal' : `${rate}x`, video.playbackRate === rate, () => { video.playbackRate = rate; renderMenu(); }));
    menu.replaceChildren(...parts);
  }

  function setLevel(index) {
    level = index;
    if (hls) hls.currentLevel = index;
    renderMenu();
  }

  function openMenu() { renderMenu(); menu.hidden = false; reveal(); }
  function closeMenu() { menu.hidden = true; reveal(); }

  /* ---------- sumber ---------- */
  function stop() {
    if (hls) { hls.destroy(); hls = null; }
  }

  function failSource() {
    if (destroyed) return;
    const at = video.currentTime || 0;
    const wasPlaying = !video.paused;
    if (current + 1 < sources.length) {
      flash(`Sumber ${sources[current].title} gagal, beralih ke ${sources[current + 1].title}`);
      load(current + 1, { at, play: wasPlaying });
    } else {
      stop();
      onFail('Video tidak bisa diputar. Link stream mungkin kedaluwarsa atau server video menolak permintaan.');
    }
  }

  function load(index, { at = 0, play = false } = {}) {
    stop();
    current = index;
    level = -1;
    levels = [];
    resume = at > 0 || play ? { at, play } : null;
    root.classList.add('is-loading');
    const url = sources[index].url;
    const Hls = window.Hls;

    if (Hls && Hls.isSupported()) {
      let networkRetries = 0;
      let mediaRecovered = false;
      const instance = new Hls();
      hls = instance;
      instance.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (hls !== instance) return;
        levels = data.levels.map((l, i) => ({ index: i, height: l.height }));
        renderMenu();
      });
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal || hls !== instance) return; // abaikan peristiwa dari instance yang sudah diganti
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < NETWORK_RETRIES) {
          networkRetries += 1;
          instance.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
          mediaRecovered = true;
          instance.recoverMediaError();
        } else failSource();
      });
      instance.loadSource(url);
      instance.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
    } else {
      onFail('Browser ini tidak mendukung pemutaran HLS.');
      return;
    }
    renderMenu();
  }

  /* ---------- tampilan ---------- */
  function paintTime() {
    const d = video.duration;
    time.textContent = `${clock(video.currentTime)} / ${clock(d)}`;
    if (scrubbing || !(d > 0) || !Number.isFinite(d)) return;
    const fraction = Math.min(1, video.currentTime / d);
    seek.value = String(Math.round(fraction * SEEK_RANGE));
    seek.style.setProperty('--played', `${fraction * 100}%`);
  }

  function paintBuffered() {
    const d = video.duration;
    if (!(d > 0) || !Number.isFinite(d)) return;
    let end = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5) end = Math.max(end, video.buffered.end(i));
    }
    seek.style.setProperty('--buffered', `${Math.min(100, (end / d) * 100)}%`);
  }

  function paintPlay() {
    const paused = video.paused;
    root.classList.toggle('is-paused', paused);
    setIcon(playBtn, paused ? 'Putar' : 'Jeda', paused ? 'play' : 'pause');
    big.setAttribute('aria-label', paused ? 'Putar' : 'Jeda');
    reveal();
  }

  function paintVolume() {
    const silent = video.muted || video.volume === 0;
    setIcon(muteBtn, silent ? 'Suarakan' : 'Senyapkan', silent ? 'volume-off' : 'volume');
    volume.value = String(video.muted ? 0 : video.volume);
    volume.style.setProperty('--played', `${(video.muted ? 0 : video.volume) * 100}%`);
  }

  const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;

  function paintFullscreen() {
    const on = fullscreenElement() === root;
    root.classList.toggle('is-fs', on);
    setIcon(fullscreenBtn, on ? 'Keluar layar penuh' : 'Layar penuh', on ? 'fullscreen-exit' : 'fullscreen');
    const orientation = typeof screen !== 'undefined' ? screen.orientation : null;
    if (on && orientation && orientation.lock) orientation.lock('landscape').catch(() => {});
    if (!on && orientation && orientation.unlock) orientation.unlock();
  }

  function toggleFullscreen() {
    if (fullscreenElement() === root) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (root.requestFullscreen) {
      root.requestFullscreen().catch(() => {});
    } else if (root.webkitRequestFullscreen) {
      root.webkitRequestFullscreen();
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen(); // iPhone: hanya <video> yang bisa layar penuh
    }
  }

  /* ---------- peristiwa ---------- */
  video.addEventListener('loadedmetadata', () => {
    paintTime();
    if (!resume) return;
    const { at, play } = resume;
    resume = null;
    if (at > 0) video.currentTime = at;
    if (play) togglePlay();
  });
  for (const type of ['play', 'pause']) video.addEventListener(type, paintPlay);
  for (const type of ['waiting', 'seeking']) video.addEventListener(type, () => root.classList.add('is-loading'));
  for (const type of ['playing', 'canplay', 'seeked']) video.addEventListener(type, () => root.classList.remove('is-loading'));
  video.addEventListener('timeupdate', () => { paintTime(); paintBuffered(); });
  video.addEventListener('progress', paintBuffered);
  video.addEventListener('durationchange', paintTime);
  video.addEventListener('volumechange', paintVolume);
  video.addEventListener('ratechange', () => { if (!menu.hidden) renderMenu(); });
  video.addEventListener('error', () => { if (!hls) failSource(); }); // jalur Safari; error hls.js ditangani di load()

  root.addEventListener('pointerdown', () => { shownBefore = root.classList.contains('show'); reveal(); }, true);
  root.addEventListener('pointermove', reveal);
  video.addEventListener('click', () => {
    if (!menu.hidden) closeMenu();
    else if (hasHover() || shownBefore) togglePlay(); // layar sentuh: ketukan pertama hanya memunculkan kontrol
  });
  big.addEventListener('click', togglePlay);
  playBtn.addEventListener('click', togglePlay);
  backBtn.addEventListener('click', () => skip(-SKIP_SECONDS));
  forwardBtn.addEventListener('click', () => skip(SKIP_SECONDS));
  muteBtn.addEventListener('click', () => { video.muted = !video.muted; });
  volume.addEventListener('input', () => { video.volume = Number(volume.value); video.muted = video.volume === 0; });
  settingsBtn.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu()));
  fullscreenBtn.addEventListener('click', toggleFullscreen);

  seek.addEventListener('pointerdown', () => { scrubbing = true; });
  for (const type of ['pointerup', 'pointercancel']) seek.addEventListener(type, () => { scrubbing = false; });
  seek.addEventListener('input', () => {
    const d = video.duration;
    if (!(d > 0) || !Number.isFinite(d)) return;
    video.currentTime = (Number(seek.value) / SEEK_RANGE) * d;
    seek.style.setProperty('--played', `${(Number(seek.value) / SEEK_RANGE) * 100}%`);
    time.textContent = `${clock(video.currentTime)} / ${clock(d)}`;
  });

  root.addEventListener('keydown', (e) => {
    if (e.target !== root) return; // tombol dan slider menangani tombolnya sendiri
    const keys = {
      ' ': togglePlay, k: togglePlay,
      ArrowLeft: () => skip(-5), ArrowRight: () => skip(5), j: () => skip(-SKIP_SECONDS), l: () => skip(SKIP_SECONDS),
      ArrowUp: () => { video.volume = Math.min(1, video.volume + 0.1); },
      ArrowDown: () => { video.volume = Math.max(0, video.volume - 0.1); },
      m: () => { video.muted = !video.muted; }, f: toggleFullscreen,
    };
    const action = keys[e.key];
    if (!action) return;
    e.preventDefault();
    action();
    reveal();
  });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) closeMenu(); });

  for (const type of ['fullscreenchange', 'webkitfullscreenchange']) {
    document.addEventListener(type, paintFullscreen);
    cleanups.push(() => document.removeEventListener(type, paintFullscreen));
  }

  paintVolume();
  paintFullscreen();

  return {
    root,
    start: () => load(0),
    destroy() {
      destroyed = true;
      stop();
      clearTimeout(hideTimer);
      clearTimeout(noteTimer);
      cleanups.forEach((fn) => fn());
      video.pause();
      video.removeAttribute('src');
    },
  };
}

/**
 * Memuat stream episode lalu memasang pemutar di container. Link stream dari API bertanda tangan dan bisa
 * kedaluwarsa: bila semua sumber gagal diputar, stream diambil ulang satu kali sebelum menampilkan error;
 * "Coba lagi" selalu mengambil stream baru.
 */
export async function mountPlayer(container, episodeId, opts = {}) {
  const { onMeta, signal, quiet } = opts;
  clear(container);
  container.append(status('Menyiapkan sumber video…'));

  let player = null;
  const stop = () => { if (player) { player.destroy(); player = null; } };
  signal?.addEventListener('abort', stop, { once: true });
  const retry = () => mountPlayer(container, episodeId, { onMeta, signal });

  try {
    const ep = await getEpisode(episodeId, { signal });
    if (signal?.aborted) return null;
    if (onMeta && !quiet) onMeta(ep);
    if (ep.sources.length === 0) throw new Error('Episode ini tidak memuat sumber video.');

    player = createPlayer(ep.sources, {
      onFail: (message) => {
        stop();
        if (signal?.aborted) return;
        if (!quiet) mountPlayer(container, episodeId, { onMeta, signal, quiet: true });
        else container.replaceChildren(errorState('Video gagal dimuat', message, retry));
      },
    });
    container.replaceChildren(player.root);
    player.start();
    return { episode: ep };
  } catch (err) {
    if (signal?.aborted) return null;
    // 5xx dari proxy = sumber/penyedia video gagal. Episode yang baru rilis sering belum selesai diproses penyedia video.
    const message = err.status >= 500
      ? 'Video belum siap atau sumber sedang gangguan. Episode yang baru rilis sering belum selesai diproses; coba episode sebelumnya atau ulangi beberapa saat lagi.'
      : err.message;
    container.replaceChildren(errorState('Gagal memuat video', message, retry));
    return null;
  }
}
