import { el, clear } from './components.js';
import { userId } from './storage.js';
import { icon } from './icons.js';

const NAME_KEY = 'xs0ciety.name.v1';

function savedName() { try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; } }
function saveName(v) { try { localStorage.setItem(NAME_KEY, v); } catch { /* ignore */ } }

function timeAgo(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'baru saja';
  if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}

async function call(url, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method, signal,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error('Tidak ada koneksi ke server.');
  }
  let json = null;
  try { json = await res.json(); } catch { /* bukan JSON */ }
  if (!res.ok || !json || json.ok === false) throw new Error(json?.error || `Gagal (HTTP ${res.status}).`);
  return json;
}

function commentItem(c) {
  return el('li', { class: 'comment' },
    el('div', { class: 'comment-head' }, el('strong', {}, c.name || 'Anonim'), el('span', { class: 'comment-time' }, timeAgo(c.at))),
    el('p', { class: 'comment-text' }, c.text));
}

/** Like + komentar per episode. Semua teks lewat textContent (el() memakai createTextNode). */
export async function mountSocial(container, episodeId, { signal } = {}) {
  clear(container);
  const uid = userId();
  const endpoint = `/api/social?ep=${encodeURIComponent(episodeId)}`;
  container.append(el('p', { class: 'state-msg' }, 'Memuat komentar…'));

  let data;
  try {
    data = await call(`${endpoint}&uid=${encodeURIComponent(uid)}`, { signal });
  } catch (err) {
    if (signal?.aborted) return;
    clear(container);
    container.append(el('h2', {}, 'Komentar'), el('p', { class: 'state-msg' }, err.message));
    return;
  }
  if (signal?.aborted) return;

  let likes = data.likes, liked = data.liked, total = data.total;
  const title = el('h2', {});
  const likeBtn = el('button', { type: 'button', class: 'btn like-btn' });
  const paintLike = () => {
    likeBtn.replaceChildren(icon('heart', { size: 16, filled: liked }), String(likes));
    likeBtn.classList.toggle('btn-primary', liked);
    likeBtn.setAttribute('aria-pressed', String(liked));
  };
  const paintTitle = () => { title.textContent = `Komentar (${total})`; };
  paintLike(); paintTitle();

  likeBtn.addEventListener('click', async () => {
    const prev = { likes, liked };
    liked = !liked; likes += liked ? 1 : -1; paintLike(); // optimistik
    likeBtn.disabled = true;
    try {
      const r = await call(endpoint, { method: 'POST', body: { action: 'like', uid } });
      likes = r.likes; liked = r.liked;
    } catch { likes = prev.likes; liked = prev.liked; }
    likeBtn.disabled = false; paintLike();
  });

  const name = el('input', { type: 'text', class: 'search-input comment-name', placeholder: 'Nama (opsional)', maxlength: '24', value: savedName() });
  const text = el('textarea', { class: 'search-input comment-input', placeholder: 'Tulis komentar…', maxlength: '500', rows: '3' });
  const msg = el('p', { class: 'state-msg comment-msg' });
  const send = el('button', { type: 'button', class: 'btn btn-primary' }, 'Kirim');
  const list = el('ul', { class: 'comment-list' }, ...data.comments.map(commentItem));
  const empty = () => { if (!list.children.length) list.append(el('li', { class: 'comment-empty' }, 'Belum ada komentar. Jadi yang pertama!')); };
  if (!data.comments.length) empty();

  send.addEventListener('click', async () => {
    const body = text.value.trim();
    if (!body) { msg.textContent = 'Komentar tidak boleh kosong.'; return; }
    send.disabled = true; msg.textContent = '';
    try {
      const r = await call(endpoint, { method: 'POST', body: { action: 'comment', uid, name: name.value.trim(), text: body } });
      saveName(name.value.trim());
      list.querySelector('.comment-empty')?.remove();
      list.prepend(commentItem(r.comment));
      total += 1; paintTitle();
      text.value = '';
    } catch (err) { msg.textContent = err.message; }
    send.disabled = false;
  });

  clear(container);
  container.append(
    el('div', { class: 'social-head' }, title, likeBtn),
    el('div', { class: 'comment-form' }, name, text, el('div', { class: 'comment-actions' }, send, msg)),
    list,
  );
}
