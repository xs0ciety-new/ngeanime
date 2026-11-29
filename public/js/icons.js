/**
 * Semua ikon UI digambar sebagai SVG lewat kode (bukan emoji / karakter simbol).
 * Dibuat dengan createElementNS, tanpa innerHTML. Warna mengikuti `color` elemen induk (currentColor).
 */
const NS = 'http://www.w3.org/2000/svg';

// Tiap ikon: daftar elemen [tag, atribut]. Stroke 2px, viewBox 24x24.
const ICONS = {
  home: [['path', { d: 'M3 10.5 12 3l9 7.5' }], ['path', { d: 'M5 9.5V21h14V9.5' }]],
  search: [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'm20 20-3.5-3.5' }]],
  bookmark: [['path', { d: 'M6 4h12v17l-6-4-6 4z' }]],
  user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M4 21c0-4 4-6 8-6s8 2 8 6' }]],
  play: [['path', { d: 'M7 4.5v15l13-7.5z', fill: 'currentColor' }]],
  info: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 11v5' }], ['path', { d: 'M12 7.6h.01' }]],
  alert: [['path', { d: 'M12 3.2 2.4 20h19.2z' }], ['path', { d: 'M12 10v4.5' }], ['path', { d: 'M12 17.4h.01' }]],
  check: [['path', { d: 'm5 12.5 4.5 4.5L19 7.5' }]],
  heart: [['path', { d: 'M12 20.5S3.5 15 3.5 8.9A4.4 4.4 0 0 1 12 7a4.4 4.4 0 0 1 8.5 1.9C20.5 15 12 20.5 12 20.5z' }]],
  'arrow-left': [['path', { d: 'M19 12H5' }], ['path', { d: 'm11 6-6 6 6 6' }]],
  'arrow-right': [['path', { d: 'M5 12h14' }], ['path', { d: 'm13 6 6 6-6 6' }]],
  close: [['path', { d: 'M6 6l12 12' }], ['path', { d: 'M18 6 6 18' }]],
  'chevron-left': [['path', { d: 'm15 5-7 7 7 7' }]],
  'chevron-right': [['path', { d: 'm9 5 7 7-7 7' }]],
  external: [['path', { d: 'M14 4h6v6' }], ['path', { d: 'M20 4 10 14' }], ['path', { d: 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5' }]],
  headset: [['path', { d: 'M4 14v-2a8 8 0 0 1 16 0v2' }], ['path', { d: 'M4 14h3v5H5a1 1 0 0 1-1-1z' }], ['path', { d: 'M20 14h-3v5h2a1 1 0 0 0 1-1z' }], ['path', { d: 'M18 19c0 1.6-2 2.2-6 2.2' }]],
  telegram: [['path', { d: 'M21 4 3 11l6 2.4L11 20l3.3-4.3L19 19.6z' }], ['path', { d: 'm9 13.4 12-9.4' }]],
  instagram: [['rect', { x: 3, y: 3, width: 18, height: 18, rx: 5 }], ['circle', { cx: 12, cy: 12, r: 4 }], ['path', { d: 'M17.4 6.6h.01' }]],
  tiktok: [['path', { d: 'M14 3v11.2a3.6 3.6 0 1 1-3.6-3.6' }], ['path', { d: 'M14 3c.4 2.7 2.1 4.4 5 4.6' }]],
};

/**
 * @param {string} name   nama ikon di ICONS
 * @param {{size?:number, filled?:boolean, class?:string}} [opts]  filled: isi warna (mis. heart yang sudah di-like)
 */
export function icon(name, { size = 20, filled = false, class: cls = '' } = {}) {
  const shapes = ICONS[name];
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', filled ? 'currentColor' : 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', `icon icon-${name}${cls ? ` ${cls}` : ''}`);
  for (const [tag, attrs] of shapes || []) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  }
  return svg;
}
