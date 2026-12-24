/* ============================================================
   edit.js: Edit & Sign page. Everything runs in the browser.
   pdf.js renders pages, pdf-export.js (pdf-lib) writes the result.
   ============================================================ */

import * as pdfjs from '../vendor/pdfjs/pdf.min.mjs';
import { exportPdf, LINE_HEIGHT } from './pdf-export.js';

const VENDOR = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = VENDOR + 'pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const el = (tag, cls, props = {}) => Object.assign(document.createElement(tag), { className: cls || '' }, props);
const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

const MAX_SIZE = 100 * 1024 * 1024;
const CSS_FONTS = {
  sans: 'Helvetica, Arial, sans-serif',
  serif: '"Times New Roman", Times, serif',
  mono: '"Courier New", Courier, monospace',
};
const SIGN_FONTS = ['Dancing Script', 'Great Vibes', 'Allura', 'Sacramento', 'Mr Dafoe',
                    'Herr Von Muellerhoff', 'Homemade Apple', 'Caveat'];
const DRAG_TOOLS = ['whiteout', 'highlight', 'draw'];
const SHAPES = {
  check: [[0, 0.55], [0.35, 1], [1, 0]],
  cross: [[0, 0], [1, 1], [0.5, 0.5], [1, 0], [0, 1]],
};
const HINTS = {
  select: 'Click an item to move or change it. Form fields can be filled directly.',
  text: 'Click where the text should go.',
  edittext: 'Click a line of text to replace it. The old text is covered, not erased: do not use this to hide secrets.',
  whiteout: 'Drag over an area to cover it. Covered content can still be extracted from the file.',
  highlight: 'Drag over an area to highlight it.',
  draw: 'Draw on the page.',
  check: 'Click to place a check mark.',
  cross: 'Click to place a cross.',
  date: "Click to place today's date.",
  place: 'Click where it should go. Press Esc to cancel.',
};

// ── State ──────────────────────────────────────────────────
let bytes = null;          // original file
let pdf = null;            // pdf.js document
let pages = [];            // { page, vp, el, canvas, layer, rendered, task }
let objs = [];
let fieldDefs = new Map(); // form field name -> { kind, initial }
let fieldVals = {};        // changed values only
let images = new Map();    // id -> { url, png, ratio }; kept out of history
let history = [], future = [];
let tool = 'select', selected = null, scale = 1, dirty = false;
let pending = null;        // image waiting to be placed: { id, width, kind }
let saved = {};            // signature / initials image ids, for this file only
let observer = null, loadToken = 0;
const style = { font: 'sans', size: 12, bold: false, italic: false, color: '#111111' };
const colors = { whiteout: '#ffffff', highlight: '#ffeb3b', ink: '#12309c' };
let inkWidth = 2;

const root = $('editor');

// ── Open / close ───────────────────────────────────────────
async function openFile(data, name) {
  if (data.byteLength > MAX_SIZE) return Toast.error('File too large', 'The limit is 100 MB.');
  const token = ++loadToken;
  let doc;
  try {
    await PDFLib.PDFDocument.load(data);     // rejects encrypted files
    doc = await pdfjs.getDocument({
      data: data.slice(), cMapUrl: VENDOR + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: VENDOR + 'standard_fonts/', isEvalSupported: false,
    }).promise;
    const loaded = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      loaded.push({ page, vp: page.getViewport({ scale: 1 }) });
    }
    if (token !== loadToken) return doc.destroy();
    reset();
    bytes = data; pdf = doc; pages = loaded;
  } catch (err) {
    console.error(err);
    const locked = /encrypt|password/i.test(err.name + ' ' + err.message);
    return Toast.error('Could not open PDF', locked
      ? 'This PDF is password-protected. Remove the protection first.'
      : 'The file may be damaged or not a PDF.');
  }

  $('edName').value = name.replace(/\.pdf$/i, '').slice(0, 92) + '-edited';
  $('edEmpty').classList.add('hidden');
  $('edMain').classList.remove('hidden');
  buildPages();
  fitWidth();
  setTool('select');
  if (root.dataset.mode === 'sign') setTool('sign');  // the Sign page goes straight to signing
  if (new TextDecoder('latin1').decode(bytes).includes('/ByteRange')) {
    Toast.warning('Already digitally signed', 'Saving changes will invalidate the existing digital signature.', 9000);
  }
}

function reset() {
  observer?.disconnect();
  pdf?.destroy();
  pdf = bytes = selected = pending = editing = null;
  pages = []; objs = []; history = []; future = []; saved = {};
  fieldDefs = new Map(); fieldVals = {}; images = new Map();
  dirty = false;
  $('edPages').replaceChildren();
  updateHistoryButtons();
}

const mayDiscard = () => !dirty || confirm('Changes you have not downloaded will be lost. Continue?');

function closeFile() {
  if (!mayDiscard()) return;
  loadToken++;
  reset();
  $('edMain').classList.add('hidden');
  $('edEmpty').classList.remove('hidden');
}

async function pick(file) {
  if (!file || !mayDiscard()) return;
  openFile(new Uint8Array(await file.arrayBuffer()), file.name);
}

// ── Pages ──────────────────────────────────────────────────
function buildPages() {
  observer = new IntersectionObserver(entries => {
    for (const e of entries) {
      const p = pages[+e.target.dataset.index];
      if (!p) continue;
      p.visible = e.isIntersecting;
      if (p.visible) renderPage(p); else releasePage(p);
    }
  }, { root: $('edScroll'), rootMargin: '800px 0px' });

  pages.forEach((p, i) => {
    p.index = i;
    p.el = el('div', 'ed-page');
    p.el.dataset.index = i;
    p.canvas = el('canvas');
    p.layer = el('div', 'ed-layer');
    p.layer.setAttribute('aria-label', 'Page ' + (i + 1));
    p.layer.addEventListener('pointerdown', e => layerDown(e, p));
    p.el.append(p.canvas, p.layer);
    $('edPages').append(p.el);
    observer.observe(p.el);
    loadFields(p);
  });
}

async function renderPage(p) {
  if (p.rendered === scale || p.rendering === scale) return;
  p.task?.cancel();
  const at = p.rendering = scale;
  // Cap the backing store: very large canvases fail on phones.
  const ratio = Math.min(at * (window.devicePixelRatio || 1),
                         Math.sqrt(16e6 / (p.vp.width * p.vp.height)));
  const viewport = p.page.getViewport({ scale: ratio });
  const canvas = el('canvas');
  canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
  try {
    p.task = p.page.render({
      canvasContext: canvas.getContext('2d', { willReadFrequently: true }),
      viewport, annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS,
    });
    await p.task.promise;
    if (at !== scale || !p.visible) return;
    p.canvas.replaceWith(canvas);
    p.canvas = canvas; p.ratio = ratio; p.rendered = at;
  } catch (err) {
    if (err.name !== 'RenderingCancelledException') console.error(err);
  } finally {
    if (p.rendering === at) p.rendering = null;
  }
}

function releasePage(p) {
  p.task?.cancel();
  p.rendering = p.rendered = null;
  p.canvas.width = p.canvas.height = 0;
}

function setScale(s) {
  finishEditing();
  const sc = $('edScroll');
  const pos = sc.scrollTop / (sc.scrollHeight || 1);
  scale = clamp(s, 0.25, 4);
  for (const p of pages) {
    p.el.style.width = p.vp.width * scale + 'px';
    p.el.style.height = p.vp.height * scale + 'px';
    if (p.visible) renderPage(p);
  }
  $('edZoom').textContent = Math.round(scale * 100) + '%';
  pages.forEach(drawPage);
  pages.forEach(placeFields);
  sc.scrollTop = pos * sc.scrollHeight;
}

function fitWidth() {
  const widest = Math.max(...pages.map(p => p.vp.width));
  setScale(clamp(($('edScroll').clientWidth - 44) / widest, 0.25, 1.5));
}

// ── History ────────────────────────────────────────────────
const snap = () => JSON.stringify({ objs, fieldVals });

function remember(state = snap()) {
  history.push(state);
  if (history.length > 100) history.shift();
  future = [];
  dirty = true;
  updateHistoryButtons();
}

function travel(back) {
  finishEditing();
  const from = back ? history : future, to = back ? future : history;
  if (!from.length) return;
  to.push(snap());
  ({ objs, fieldVals } = JSON.parse(from.pop()));
  dirty = true;
  select(null);
  pages.forEach(drawPage);
  updateHistoryButtons();
}
const undo = () => travel(true);
const redo = () => travel(false);

function updateHistoryButtons() {
  $('edUndo').disabled = !history.length;
  $('edRedo').disabled = !future.length;
}

// ── Objects: drawing ───────────────────────────────────────
function drawPage(p) {
  p.layer.querySelectorAll('.ed-obj, .ed-cover').forEach(n => n.remove());
  for (const o of objs) if (o.page === p.index) drawObj(p, o);
  syncFields(p);
}

function setBox(node, b) {
  node.style.left = b.x * scale + 'px';
  node.style.top = b.y * scale + 'px';
  node.style.width = b.w * scale + 'px';
  node.style.height = b.h * scale + 'px';
}

function styleText(n, o) {
  n.style.left = o.x * scale + 'px';
  n.style.top = o.y * scale + 'px';
  n.style.fontFamily = CSS_FONTS[o.font];
  n.style.fontSize = o.size * scale + 'px';
  n.style.fontWeight = o.bold ? 700 : 400;
  n.style.fontStyle = o.italic ? 'italic' : 'normal';
  n.style.color = o.color;
}

function drawObj(p, o) {
  if (o.cover) {
    const c = el('div', 'ed-cover');
    setBox(c, o.cover);
    c.style.background = o.cover.color;
    p.layer.append(c);
  }
  const n = el('div', 'ed-obj t-' + o.type);
  n.dataset.id = o.id;
  n.tabIndex = 0;
  n.setAttribute('role', 'group');
  n.setAttribute('aria-label', o.type);

  if (o.type === 'text') {
    styleText(n, o);
    n.append(el('div', 'ed-text', { textContent: o.text }));
    n.addEventListener('dblclick', () => startEditing(o));
  } else {
    setBox(n, o);
    if (o.type === 'image') n.append(el('img', '', { src: images.get(o.img).url, alt: '' }));
    else if (o.type === 'ink') n.append(inkSvg(o.pts.map(([x, y]) => [x * o.w, y * o.h]), o.w, o.h, o));
    else n.style.background = o.color;
  }

  n.addEventListener('pointerdown', e => objDown(e, p, o, n));
  n.addEventListener('focus', () => { if (tool === 'select') select(o.id); });
  p.layer.append(n);
  if (o.id === selected) markSelected(n);
}

function inkSvg(pts, w, h, { color, width }) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const line = document.createElementNS(ns, 'polyline');
  const attrs = { points: pts.map(p => p.join(',')).join(' '), fill: 'none', stroke: color,
                  'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  for (const [k, v] of Object.entries(attrs)) line.setAttribute(k, v);
  svg.append(line);
  return svg;
}

const nodeOf = id => root.querySelector(`.ed-obj[data-id="${id}"]`);
const current = () => objs.find(o => o.id === selected);

function markSelected(n) {
  n.classList.add('sel');
  if (!n.querySelector('.ed-handle')) n.append(el('span', 'ed-handle'));
}

function select(id) {
  if (editing && editing.id !== id) finishEditing();
  root.querySelectorAll('.ed-obj.sel').forEach(n => {
    if (n.dataset.id !== id) { n.classList.remove('sel'); n.querySelector('.ed-handle')?.remove(); }
  });
  selected = id;
  const n = id && nodeOf(id);
  if (n) markSelected(n);
  showProps();
}

function addObj(o, { edit = false, keepTool = false } = {}) {
  remember();
  o.id = uid();
  objs.push(o);
  drawPage(pages[o.page]);
  if (!keepTool) { setTool('select'); select(o.id); }
  if (edit) startEditing(o, true);
}

function removeObj(id) {
  finishEditing();
  if (!objs.some(o => o.id === id)) return;
  remember();
  objs = objs.filter(o => o.id !== id);
  select(null);
  pages.forEach(drawPage);
}

// ── Text editing ───────────────────────────────────────────
// One edit session is one undo step. For a new box, addObj already made it.
let editing = null, editingBefore = '', editingNew = false, editingStyled = false;

function startEditing(o, isNew = false) {
  finishEditing();
  if (!objs.includes(o)) return;
  editing = o; editingBefore = snap(); editingNew = isNew; editingStyled = false;
  select(o.id);
  const n = nodeOf(o.id), t = n.querySelector('.ed-text');
  n.classList.add('editing');
  t.setAttribute('contenteditable', 'plaintext-only');
  if (!t.isContentEditable) t.setAttribute('contenteditable', 'true');
  t.focus();
  getSelection().selectAllChildren(t);
  t.addEventListener('blur', e => {
    // Keep editing while the properties bar is used.
    if (editing === o && !$('edProps').contains(e.relatedTarget)) finishEditing();
  });
}

function finishEditing() {
  if (!editing) return;
  const o = editing, n = nodeOf(o.id);
  editing = null;
  if (!n) return;
  const text = n.querySelector('.ed-text').innerText.replace(/\r/g, '').replace(/ /g, ' ').replace(/\n$/, '');
  const changed = text !== o.text || editingStyled;
  const pointless = o.cover ? editingNew && !changed : !text.trim();
  if (pointless) {
    objs = objs.filter(x => x !== o);
    if (editingNew) history.pop(); else remember(editingBefore);
    if (selected === o.id) selected = null;
  } else if (changed) {
    if (!editingNew) remember(editingBefore);
    o.text = text;
  }
  drawPage(pages[o.page]);
  updateHistoryButtons();
  showProps();
}

// ── Pointer handling ───────────────────────────────────────
function pointIn(p, e) {
  const r = p.layer.getBoundingClientRect();
  return {
    x: clamp((e.clientX - r.left) / scale, 0, p.vp.width),
    y: clamp((e.clientY - r.top) / scale, 0, p.vp.height),
  };
}

function track(e, move, done) {
  const id = e.pointerId;
  const mv = ev => { if (ev.pointerId === id) move(ev); };
  const up = ev => {
    if (ev.pointerId !== id) return;
    for (const t of ['pointerup', 'pointercancel']) window.removeEventListener(t, up);
    window.removeEventListener('pointermove', mv);
    done?.();
  };
  window.addEventListener('pointermove', mv);
  for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, up);
}

function objDown(e, p, o, n) {
  if (tool !== 'select' || e.button) return;
  e.stopPropagation();
  const resize = e.target.classList.contains('ed-handle');
  if (n.classList.contains('editing') && !resize) return;
  finishEditing();
  if (!n.isConnected) n = nodeOf(o.id);      // finishing an edit redraws the page
  if (!n) return;
  select(o.id);
  const before = snap(), start = pointIn(p, e), o0 = { ...o };
  const box0 = n.getBoundingClientRect();
  const w0 = box0.width / scale, h0 = box0.height / scale;
  let moved = false;

  track(e, ev => {
    const pt = pointIn(p, ev), dx = pt.x - start.x, dy = pt.y - start.y;
    if (!moved && Math.hypot(dx, dy) * scale < 3) return;
    moved = true;
    if (!resize) {
      o.x = clamp(o0.x + dx, 0, Math.max(0, p.vp.width - w0));
      o.y = clamp(o0.y + dy, 0, Math.max(0, p.vp.height - h0));
    } else if (o.type === 'text') {
      o.size = clamp(Math.round(o0.size * (w0 + dx) / w0 * 2) / 2, 4, 144);
    } else if (o.type === 'image') {
      o.w = clamp(o0.w + dx, 8, p.vp.width);
      o.h = o.w * o0.h / o0.w;
    } else {
      o.w = clamp(o0.w + dx, 4, p.vp.width);
      o.h = clamp(o0.h + dy, 4, p.vp.height);
    }
    if (o.type === 'text') styleText(n, o); else setBox(n, o);
  }, () => {
    if (!moved) return;
    remember(before);
    drawPage(p);
    showProps();
  });
}

function layerDown(e, p) {
  if (e.button || e.target.closest('.ed-form, .ed-obj.editing')) return;
  finishEditing();
  const pt = pointIn(p, e);

  if (tool === 'select') return select(null);
  if (tool === 'draw') return drawInk(e, p, pt);
  if (tool === 'whiteout' || tool === 'highlight') return drawBox(e, p, pt);

  e.preventDefault();
  if (tool === 'text') {
    addObj({ type: 'text', page: p.index, text: '', ...style, x: pt.x, y: pt.y - style.size * LINE_HEIGHT / 2 }, { edit: true });
  } else if (tool === 'date') {
    addObj({ type: 'text', page: p.index, text: new Date().toLocaleDateString(), ...style, x: pt.x, y: pt.y - style.size * LINE_HEIGHT / 2 });
  } else if (SHAPES[tool]) {
    addObj({ type: 'ink', page: p.index, x: pt.x - 6, y: pt.y - 6, w: 12, h: 12, pts: SHAPES[tool], color: style.color, width: 1.5 }, { keepTool: true });
  } else if (tool === 'place' && pending) {
    placeImage(p, pt);
  } else if (tool === 'edittext') {
    replaceText(p, pt);
  }
}

function placeImage(p, pt) {
  const { id, width } = pending, ratio = images.get(id).ratio;
  const w = Math.min(width, p.vp.width * 0.8, p.vp.height * 0.8 * ratio), h = w / ratio;
  addObj({
    type: 'image', page: p.index, img: id, w, h,
    x: clamp(pt.x - w / 2, 0, p.vp.width - w), y: clamp(pt.y - h / 2, 0, p.vp.height - h),
  });
}

function drawBox(e, p, a) {
  const kind = tool, temp = el('div', 'ed-temp');
  temp.style.background = colors[kind];
  temp.style.opacity = 0.6;
  p.layer.append(temp);
  let b = { x: a.x, y: a.y, w: 0, h: 0 };
  track(e, ev => {
    const c = pointIn(p, ev);
    b = { x: Math.min(a.x, c.x), y: Math.min(a.y, c.y), w: Math.abs(c.x - a.x), h: Math.abs(c.y - a.y) };
    setBox(temp, b);
  }, () => {
    temp.remove();
    if (b.w > 2 && b.h > 2) addObj({ type: kind, page: p.index, ...b, color: colors[kind] }, { keepTool: true });
  });
}

function drawInk(e, p, a) {
  const pts = [[a.x, a.y]], temp = el('div', 'ed-cover');
  setBox(temp, { x: 0, y: 0, w: p.vp.width, h: p.vp.height });
  p.layer.append(temp);
  track(e, ev => {
    const c = pointIn(p, ev), last = pts[pts.length - 1];
    if (Math.hypot(c.x - last[0], c.y - last[1]) < 0.7) return;
    pts.push([c.x, c.y]);
    temp.replaceChildren(inkSvg(pts, p.vp.width, p.vp.height, { color: colors.ink, width: inkWidth }));
  }, () => {
    temp.remove();
    if (pts.length < 2) pts.push([a.x + 0.1, a.y]);
    const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    const w = Math.max(Math.max(...xs) - x, 0.1), h = Math.max(Math.max(...ys) - y, 0.1);
    addObj({ type: 'ink', page: p.index, x, y, w, h, color: colors.ink, width: inkWidth,
             pts: pts.map(q => [(q[0] - x) / w, (q[1] - y) / h]) }, { keepTool: true });
  });
}

// ── Replace existing text ──────────────────────────────────
async function textRuns(p) {
  if (p.runs) return p.runs;
  const content = await p.page.getTextContent();
  return p.runs = content.items.filter(i => i.str && i.str.trim()).map(i => {
    const m = pdfjs.Util.transform(p.vp.transform, i.transform);
    const size = Math.hypot(m[2], m[3]);
    return {
      str: i.str, x: m[4], base: m[5], w: i.width * Math.hypot(p.vp.transform[0], p.vp.transform[1]),
      size, fontName: i.fontName, family: content.styles[i.fontName]?.fontFamily || 'sans-serif',
      flat: Math.abs(m[1]) < 0.01 * size && m[0] > 0,
    };
  });
}

async function replaceText(p, pt) {
  const runs = await textRuns(p);
  if (!pages.includes(p)) return;
  const hit = runs.find(r => r.flat && pt.x >= r.x - 2 && pt.x <= r.x + r.w + 2 &&
                             pt.y >= r.base - r.size * 1.05 && pt.y <= r.base + r.size * 0.35);
  if (!hit) {
    return Toast.info('No editable text here', runs.length
      ? 'Click directly on a line of horizontal text.'
      : 'This page looks like a scan. Use Whiteout and then Text.');
  }

  // Join neighbouring runs on the same baseline into one line.
  const line = runs.filter(r => r.flat && Math.abs(r.base - hit.base) < hit.size * 0.2)
                   .sort((a, b) => a.x - b.x);
  let lo = line.indexOf(hit), hi = lo;
  const near = (a, b) => b.x - (a.x + a.w) < hit.size * 0.9;
  while (lo > 0 && near(line[lo - 1], line[lo])) lo--;
  while (hi < line.length - 1 && near(line[hi], line[hi + 1])) hi++;
  const run = line.slice(lo, hi + 1);
  let text = '';
  run.forEach((r, i) => {
    const prev = run[i - 1];
    if (prev && r.x - (prev.x + prev.w) > hit.size * 0.12 && !/\s$/.test(text) && !/^\s/.test(r.str)) text += ' ';
    text += r.str;
  });

  const size = Math.max(...run.map(r => r.size));
  const end = run[run.length - 1];
  const cover = { x: run[0].x - 1, y: hit.base - size * 0.95, w: end.x + end.w - run[0].x + 2, h: size * 1.2 };
  const { bg, fg } = sampleColors(p, cover);
  cover.color = bg;

  let name = '';
  try { name = p.page.commonObjs.get(hit.fontName)?.name || ''; } catch { /* font not loaded yet */ }
  const o = {
    type: 'text', page: p.index, text, size: Math.round(size * 10) / 10, color: fg, cover, x: run[0].x,
    font: /mono|courier/i.test(hit.family + name) ? 'mono'
        : hit.family.includes('sans-serif') ? 'sans' : hit.family.includes('serif') ? 'serif' : 'sans',
    bold: /bold|black|heavy/i.test(name), italic: /italic|oblique/i.test(name),
  };
  o.y = hit.base - baseline(o) * o.size;
  addObj(o, { edit: true });
}

/** Background = most common colour in the box; text = colour furthest from it. */
function sampleColors(p, b) {
  const fallback = { bg: '#ffffff', fg: '#111111' };
  if (!p.rendered) return fallback;
  const k = p.ratio;
  const x = Math.max(0, Math.floor(b.x * k)), y = Math.max(0, Math.floor(b.y * k));
  const w = Math.min(p.canvas.width - x, Math.ceil(b.w * k)), h = Math.min(p.canvas.height - y, Math.ceil(b.h * k));
  if (w < 1 || h < 1) return fallback;
  const d = p.canvas.getContext('2d').getImageData(x, y, w, h).data;
  const counts = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const c = d[i] << 16 | d[i + 1] << 8 | d[i + 2];
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const hex = c => '#' + c.toString(16).padStart(6, '0');
  const bg = [...counts].sort((a, c) => c[1] - a[1])[0][0];
  const dist = c => Math.abs((c >> 16) - (bg >> 16)) + Math.abs((c >> 8 & 255) - (bg >> 8 & 255)) + Math.abs((c & 255) - (bg & 255));
  let fg = bg;
  for (const c of counts.keys()) if (dist(c) > dist(fg)) fg = c;
  return { bg: hex(bg), fg: dist(fg) > 60 ? hex(fg) : fallback.fg };
}

// ── Text metrics shared with export ────────────────────────
const measure = document.createElement('canvas').getContext('2d');
const cssFont = (o, px) => `${o.italic ? 'italic ' : ''}${o.bold ? '700 ' : ''}${px}px ${CSS_FONTS[o.font]}`;

function baseline(o) {
  measure.font = cssFont(o, 100);
  const m = measure.measureText('x');
  const A = m.fontBoundingBoxAscent / 100, D = m.fontBoundingBoxDescent / 100;
  return (LINE_HEIGHT - (A + D)) / 2 + A;
}

/** For text outside the standard PDF fonts (e.g. Telugu, Chinese): embed as an image. */
async function rasterizeText(o) {
  const k = 4, lines = o.text.split('\n'), px = o.size * k, pad = px * 0.3;
  const base = baseline(o);
  measure.font = cssFont(o, px);
  const c = el('canvas');
  c.width = Math.ceil(Math.max(...lines.map(l => measure.measureText(l).width)) + pad);
  c.height = Math.ceil(lines.length * px * LINE_HEIGHT + pad);
  const g = c.getContext('2d');
  g.font = cssFont(o, px);
  g.fillStyle = o.color;
  lines.forEach((l, i) => g.fillText(l, 0, (i * LINE_HEIGHT + base) * px));
  return { png: await canvasPng(c), w: c.width / k, h: c.height / k };
}

const canvasPng = c => new Promise((ok, no) =>
  c.toBlob(async b => b ? ok(new Uint8Array(await b.arrayBuffer())) : no(new Error('Could not encode image')), 'image/png'));

// ── Form fields ────────────────────────────────────────────
async function loadFields(p) {
  let anns;
  try { anns = await p.page.getAnnotations({ intent: 'display' }); } catch { return; }
  if (!pages.includes(p)) return;
  p.fields = [];
  for (const a of anns) {
    if (a.subtype !== 'Widget' || a.hidden) continue;
    const f = makeField(p, a);
    if (!f) continue;
    const [x1, y1, x2, y2] = p.vp.convertToViewportRectangle(a.rect);
    f.box = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
    f.node.classList.add('ed-form');
    f.node.setAttribute('aria-label', a.alternativeText || a.fieldName || 'Form field');
    if (a.readOnly) f.node.disabled = true;
    p.fields.push(f);
  }
  p.layer.prepend(...p.fields.map(f => f.node));
  placeFields(p);
  syncFields(p);
}

function makeField(p, a) {
  const name = a.fieldName;
  const define = (kind, initial) => { if (!fieldDefs.has(name)) fieldDefs.set(name, { kind, initial }); };
  const value = () => name in fieldVals ? fieldVals[name] : fieldDefs.get(name).initial;
  const change = v => { remember(); fieldVals[name] = v; pages.forEach(syncFields); };

  if (a.fieldType === 'Tx') {
    define('text', Array.isArray(a.fieldValue) ? a.fieldValue.join('\n') : a.fieldValue || '');
    const node = el(a.multiLine ? 'textarea' : 'input');
    if (!a.multiLine) node.type = a.password ? 'password' : 'text';
    if (a.maxLen) node.maxLength = a.maxLen;
    node.autocomplete = 'off';
    let fresh = true;                        // one undo step per visit to the field
    node.addEventListener('focus', () => { fresh = true; });
    node.addEventListener('input', () => {
      if (fresh) { remember(); fresh = false; }
      fieldVals[name] = node.value;
      dirty = true;
      pages.forEach(syncFields);
    });
    return { node, font: a.defaultAppearanceData?.fontSize || 0, multi: a.multiLine,
             sync: () => { if (node.value !== value()) node.value = value(); } };
  }

  if (a.fieldType === 'Btn' && (a.checkBox || a.radioButton)) {
    const on = a.checkBox ? a.exportValue : a.buttonValue;
    define('button', a.fieldValue && a.fieldValue !== 'Off' ? a.fieldValue : '');
    const node = el('input', '', { type: a.checkBox ? 'checkbox' : 'radio' });
    node.addEventListener('change', () => change(node.checked ? on : ''));
    return { node, sync: () => { node.checked = value() === on; } };
  }

  if (a.fieldType === 'Ch') {
    // Values are handled as display text, which is what pdf-lib selects by.
    const raw = Array.isArray(a.fieldValue) ? a.fieldValue : a.fieldValue ? [a.fieldValue] : [];
    const options = a.options || [];
    define('choice', raw.map(v => options.find(op => op.exportValue === v)?.displayValue ?? v));
    const node = el('select', '', { multiple: !!a.multiSelect });
    if (!a.multiSelect) node.append(new Option('', ''));
    for (const op of options) node.append(new Option(op.displayValue, op.displayValue));
    node.addEventListener('change', () => change([...node.selectedOptions].map(op => op.value).filter(Boolean)));
    return { node, font: 0, sync: () => {
      const v = value();
      for (const op of node.options) op.selected = v.includes(op.value) || (!v.length && op.value === '');
    } };
  }

  if (a.fieldType === 'Sig' && !a.fieldValue) {
    const node = el('button', '', { type: 'button', textContent: 'Sign here' });
    const f = { node, sync() {
      const b = f.box;
      node.classList.toggle('hidden', objs.some(o => o.page === p.index && o.type === 'image' &&
        o.x < b.x + b.w && o.x + o.w > b.x && o.y < b.y + b.h && o.y + o.h > b.y));
    } };
    node.addEventListener('click', () => askSignature('sign', id => {
      const b = f.box, r = images.get(id).ratio, w = Math.min(b.w, b.h * r), h = w / r;
      addObj({ type: 'image', page: p.index, img: id, w, h, x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2 });
    }));
    return f;
  }
  return null;
}

function placeFields(p) {
  for (const f of p.fields || []) {
    setBox(f.node, f.box);
    const fit = f.multi ? 12 : clamp(f.box.h * 0.65, 4, 14);
    f.node.style.fontSize = (f.font || fit) * scale + 'px';
  }
}
function syncFields(p) { for (const f of p.fields || []) f.sync(); }

// ── Tools and properties ───────────────────────────────────
function setTool(t) {
  finishEditing();
  if (t === 'sign' || t === 'initials') return askSignature(t, id => {
    pending = { id, width: t === 'sign' ? 160 : 60, kind: t };
    setTool('place');
  });
  if (t === 'image') return $('edImage').click();
  if (t !== 'place') pending = null;
  tool = t;
  root.dataset.tool = t;
  root.toggleAttribute('data-drag', DRAG_TOOLS.includes(t));
  root.querySelectorAll('.ed-tool').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.tool === (pending?.kind || t))));
  $('edHint').textContent = HINTS[t] || '';
  select(null);
}

/** What the properties bar is about: the selected object, or the active tool. */
function propKind() {
  const o = current();
  if (o) return o.type;
  return tool === 'draw' ? 'ink' : tool === 'date' ? 'text' : SHAPES[tool] ? 'shape' : tool;
}

function showProps() {
  const o = current(), kind = propKind(), text = kind === 'text', s = o || style;
  $('propNew').classList.toggle('hidden', !pending?.kind);
  $('propText').classList.toggle('hidden', !text);
  $('propWidth').classList.toggle('hidden', kind !== 'ink');
  $('propColor').classList.toggle('hidden', !['text', 'ink', 'shape', 'whiteout', 'highlight'].includes(kind));
  $('propDelete').classList.toggle('hidden', !o);
  if (text) {
    $('propFont').value = s.font;
    $('propSize').value = s.size;
    $('propBold').setAttribute('aria-pressed', String(s.bold));
    $('propItalic').setAttribute('aria-pressed', String(s.italic));
  }
  $('propWidth').value = o?.width ?? inkWidth;
  $('propColor').value = o?.color || colors[kind] || style.color;
}

function setProp(key, value) {
  const o = current(), kind = propKind();
  if (o) {
    if (editing === o) editingStyled = true; else remember();
    o[key] = value;
    if (o.type === 'text') styleText(nodeOf(o.id), o); else drawPage(pages[o.page]);
  }
  // Remember the choice for the next object, except when matching replaced text.
  if ((kind === 'text' || kind === 'shape') && !o?.cover) style[key] = value;
  else if (key === 'color' && kind in colors) colors[kind] = value;
  else if (key === 'width') inkWidth = value;
  showProps();
}

const number = (node, lo, hi, key) => {
  const v = parseFloat(node.value);
  if (Number.isFinite(v)) setProp(key, clamp(v, lo, hi)); else showProps();
};
$('propFont').addEventListener('change', e => setProp('font', e.target.value));
$('propSize').addEventListener('change', e => number(e.target, 4, 144, 'size'));
$('propWidth').addEventListener('change', e => number(e.target, 0.5, 20, 'width'));
$('propColor').addEventListener('change', e => setProp('color', e.target.value));
for (const [id, key] of [['propBold', 'bold'], ['propItalic', 'italic']]) {
  $(id).addEventListener('click', () => setProp(key, !(current() || style)[key]));
}
$('propDelete').addEventListener('click', () => removeObj(selected));
$('propNew').addEventListener('click', () => {
  const kind = pending?.kind;
  if (!kind) return;
  delete saved[kind];
  setTool(kind);
});

// ── Images ─────────────────────────────────────────────────
async function addImage(canvas) {
  const id = uid();
  images.set(id, { url: canvas.toDataURL('image/png'), png: await canvasPng(canvas), ratio: canvas.width / canvas.height });
  return id;
}

async function fileToCanvas(file, max) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = el('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c;
}

$('edImage').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const c = await fileToCanvas(file, 2000);
    pending = { id: await addImage(c), width: Math.min(240, c.width * 0.75) };
    setTool('place');
  } catch { Toast.error('Could not read image', 'Use a PNG or JPEG file.'); }
});

/** Crop to non-transparent pixels. Returns null if nothing is drawn. */
function trim(c) {
  const { width: W, height: H } = c, d = c.getContext('2d').getImageData(0, 0, W, H).data;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (d[(y * W + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = y; }
  }
  if (x1 < 0) return null;
  const pad = 4, out = el('canvas');
  out.width = x1 - x0 + 1 + pad * 2; out.height = y1 - y0 + 1 + pad * 2;
  out.getContext('2d').drawImage(c, pad - x0, pad - y0);
  return out;
}

// ── Signature dialog ───────────────────────────────────────
const sg = { kind: 'sign', tab: 'draw', strokes: [], font: SIGN_FONTS[0], upload: null, done: null };

async function askSignature(kind, done) {
  if (saved[kind]) return done(saved[kind]);
  Object.assign(sg, { kind, done, strokes: [], upload: null });
  $('sgTitle').textContent = kind === 'sign' ? 'Create your signature' : 'Create your initials';
  $('sgText').placeholder = kind === 'sign' ? 'Type your name' : 'Type your initials';
  $('sgText').value = $('sgFile').value = $('sgError').textContent = '';
  $('sgPreview').classList.add('hidden');
  $('sgDialog').showModal();
  sgTab('draw');
  sgFonts();
}

function sgTab(t) {
  sg.tab = t;
  $('sgError').textContent = '';
  document.querySelectorAll('[data-sg]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.sg === t)));
  document.querySelectorAll('[data-pane]').forEach(d => d.classList.toggle('hidden', d.dataset.pane !== t));
  if (t === 'draw') sgPaint();
  if (t === 'type') { fitSamples(); $('sgText').focus(); }
}

function sgPaint() {
  const c = $('sgCanvas'), k = 3, r = c.getBoundingClientRect();
  if (!r.width) return;                      // tab is hidden
  c.width = r.width * k; c.height = r.height * k;
  const g = c.getContext('2d');
  g.scale(k, k);
  Object.assign(g, { lineWidth: 2.4, lineCap: 'round', lineJoin: 'round', strokeStyle: $('sgInk').value });
  for (const s of sg.strokes) {
    g.beginPath();
    g.moveTo(...s[0]);
    for (let i = 1; i < s.length - 1; i++) {
      g.quadraticCurveTo(...s[i], (s[i][0] + s[i + 1][0]) / 2, (s[i][1] + s[i + 1][1]) / 2);
    }
    const end = s[s.length - 1];
    g.lineTo(end[0] + (s.length === 1 ? 0.1 : 0), end[1]);
    g.stroke();
  }
}

function sgFonts() {
  $('sgFonts').replaceChildren(...SIGN_FONTS.map(f => {
    const b = el('button', '', { type: 'button', textContent: $('sgText').value || (sg.kind === 'sign' ? 'Your name' : 'AB') });
    b.style.fontFamily = `"${f}", cursive`;
    b.style.color = $('sgInk').value;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', f);
    b.title = f;
    b.setAttribute('aria-checked', String(f === sg.font));
    b.addEventListener('click', () => { sg.font = f; sgFonts(); });
    return b;
  }));
  fitSamples();
  // A font's width is only known once it has loaded.
  Promise.all(SIGN_FONTS.map(f => document.fonts.load(`32px "${f}"`))).then(fitSamples);
}

/** Shrink long names so each sample shows the whole signature. */
function fitSamples() {
  for (const b of $('sgFonts').children) {
    b.style.fontSize = '';
    if (b.scrollWidth > b.clientWidth) {
      b.style.fontSize = Math.max(12, 30 * (b.clientWidth - 32) / (b.scrollWidth - 16)) + 'px';
    }
  }
}

async function sgResult() {
  if (sg.tab === 'draw') return sg.strokes.length ? trim($('sgCanvas')) : null;
  if (sg.tab === 'upload') return sg.upload && trim(sg.upload);
  const text = $('sgText').value.trim();
  if (!text) return null;
  const font = `160px "${sg.font}"`;
  await document.fonts.load(font, text);
  const c = el('canvas'), g = c.getContext('2d');
  g.font = font;
  c.width = Math.ceil(g.measureText(text).width) + 240; c.height = 420;
  g.font = font;                             // resizing a canvas resets it
  g.fillStyle = $('sgInk').value;
  g.fillText(text, 120, 260);
  return trim(c);
}

async function sgLoad() {
  const file = $('sgFile').files[0];
  if (!file) return;
  try {
    const c = await fileToCanvas(file, 1200);
    if ($('sgWhite').checked) {
      const g = c.getContext('2d'), im = g.getImageData(0, 0, c.width, c.height), d = im.data;
      for (let i = 0; i < d.length; i += 4) {
        const light = Math.min(d[i], d[i + 1], d[i + 2]);
        if (light > 180) d[i + 3] = Math.min(d[i + 3], Math.max(0, (235 - light) / 55 * 255));
      }
      g.putImageData(im, 0, 0);
    }
    sg.upload = c;
    $('sgPreview').src = c.toDataURL();
    $('sgPreview').classList.remove('hidden');
  } catch { $('sgError').textContent = 'Could not read that image. Use a PNG or JPEG file.'; }
}

$('sgCanvas').addEventListener('pointerdown', e => {
  e.preventDefault();
  const at = ev => { const r = $('sgCanvas').getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  $('sgError').textContent = '';
  const s = [at(e)];
  sg.strokes.push(s);
  sgPaint();
  track(e, ev => { s.push(at(ev)); sgPaint(); });
});
document.querySelectorAll('[data-sg]').forEach(b => b.addEventListener('click', () => sgTab(b.dataset.sg)));
$('sgClear').addEventListener('click', () => { sg.strokes = []; sgPaint(); });
$('sgText').addEventListener('input', sgFonts);
$('sgInk').addEventListener('change', () => { sgPaint(); sgFonts(); });
$('sgFile').addEventListener('change', sgLoad);
$('sgWhite').addEventListener('change', sgLoad);
$('sgCancel').addEventListener('click', () => $('sgDialog').close());
$('sgDialog').addEventListener('close', () => { if (tool === 'place') setTool('select'); });
$('sgDialog').querySelector('form').addEventListener('submit', e => { e.preventDefault(); $('sgUse').click(); });
$('sgUse').addEventListener('click', async () => {
  const c = await sgResult();
  if (!c) { $('sgError').textContent = 'Nothing to use yet. Draw, type or upload first.'; return; }
  const id = saved[sg.kind] = await addImage(c);
  $('sgDialog').addEventListener('close', () => sg.done(id), { once: true });
  $('sgDialog').close();
});

// ── Save ───────────────────────────────────────────────────
async function buildPdf() {
  finishEditing();
  const fields = Object.entries(fieldVals)
    .map(([name, value]) => ({ name, value, ...fieldDefs.get(name) }))
    .filter(f => JSON.stringify(f.value) !== JSON.stringify(f.initial));
  return exportPdf(PDFLib, {
    bytes, objs, fields,
    pages: pages.map(p => ({ transform: p.vp.transform, height: p.vp.height })),
    images: new Map([...images].map(([k, v]) => [k, v.png])),
  }, { baseline, rasterizeText });
}

$('edSave').addEventListener('click', async () => {
  const btn = $('edSave');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const out = await buildPdf();
    const url = URL.createObjectURL(new Blob([out], { type: 'application/pdf' }));
    const name = ($('edName').value.trim() || 'document').replace(/[\\/:*?"<>|]/g, '_') + '.pdf';
    const a = el('a', '', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    dirty = false;
    Toast.success('Saved', name);
  } catch (err) {
    console.error(err);
    Toast.error('Could not save', err.message, 9000);
  } finally {
    btn.disabled = false; btn.textContent = 'Download PDF';
  }
});

// ── Wiring ─────────────────────────────────────────────────
root.querySelectorAll('.ed-tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
$('edUndo').addEventListener('click', undo);
$('edRedo').addEventListener('click', redo);
$('edZoomIn').addEventListener('click', () => setScale(scale * 1.2));
$('edZoomOut').addEventListener('click', () => setScale(scale / 1.2));
$('edClose').addEventListener('click', closeFile);

const drop = $('edDrop'), fileInput = $('edFile');
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { pick(fileInput.files[0]); fileInput.value = ''; });
root.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag-over'); });
root.addEventListener('dragleave', () => drop.classList.remove('drag-over'));
root.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drag-over'); pick(e.dataTransfer.files[0]); });

document.addEventListener('keydown', e => {
  if (!pdf || $('sgDialog').open) return;
  if (e.key === 'Escape') { if (editing) finishEditing(); else setTool('select'); return; }
  if (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase(), o = current();
  if (ctrl && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (ctrl && key === 'y') { e.preventDefault(); redo(); return; }
  if (!o || e.target.closest?.('button, a')) return;
  const step = e.shiftKey ? 10 : 1;
  const move = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] }[key];
  if (key === 'delete' || key === 'backspace') { e.preventDefault(); removeObj(o.id); }
  else if (key === 'enter' && o.type === 'text') { e.preventDefault(); startEditing(o); }
  else if (move) {
    e.preventDefault();
    if (!e.repeat) remember();
    o.x += move[0]; o.y += move[1];
    const n = nodeOf(o.id);
    n.style.left = o.x * scale + 'px'; n.style.top = o.y * scale + 'px';
  }
});

window.addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });

// Handoff from the workspace: /edit?file=<id>&name=<name>
const query = new URLSearchParams(location.search);
if (query.get('file')) {
  try {
    const r = await fetch('/api/download/' + encodeURIComponent(query.get('file')));
    if (!r.ok) throw new Error('not found');
    await openFile(new Uint8Array(await r.arrayBuffer()), query.get('name') || 'document');
  } catch {
    Toast.error('File not found', 'It may have expired. Open it again.');
  }
  window.history.replaceState(null, '', location.pathname);
}
