// 228 Zine background remover. Everything happens in this browser tab:
// no uploads, no cookies, no storage, no analytics.
//
// Two modes:
//   ai    - @imgly/background-removal (an ONNX model run with WebAssembly),
//           loaded from ./vendor and ./data on this same site, only when used.
//   paper - plain colour keying for scans: pixels close to the background
//           colour become transparent, with a soft edge and halo cleanup.

const $ = (id) => document.getElementById(id);
const els = {
  drop: $('drop'), file: $('file'), list: $('list'), status: $('status'),
  runAll: $('runAll'), saveAll: $('saveAll'), clear: $('clear'),
  paperControls: $('paperControls'), tol: $('tol'), soft: $('soft'),
  tolOut: $('tolOut'), softOut: $('softOut'), edgesOnly: $('edgesOnly'),
  crop: $('crop'), darkPreview: $('darkPreview'),
  bgSwatch: $('bgSwatch'), bgLabel: $('bgLabel'),
};

let mode = 'ai';
let items = [];          // { id, name, bitmap, el, orig, out, result, resultMode, pick }
let nextId = 1;
let busy = false;
let selected = null;     // item whose colour pick is shown in the controls

// ---------- adding images ----------

async function addFiles(files) {
  const images = [...files].filter((f) => f.type.startsWith('image/'));
  if (!images.length) return;
  for (const file of images) {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      addItem(file.name || 'pasted-image.png', bitmap);
    } catch {
      setStatus(`Couldn't open ${file.name}. Is it an image?`, true);
    }
  }
  updateButtons();
  if (!busy) setStatus(`${items.length} image${items.length === 1 ? '' : 's'} ready. Press “remove backgrounds”.`);
}

function addItem(name, bitmap) {
  const item = { id: nextId++, name, bitmap, result: null, resultMode: null, pick: null };
  const el = document.createElement('div');
  el.className = 'item';
  el.innerHTML = `
    <div class="head">
      <span class="name"></span>
      <span class="bar" style="margin:0">
        <button class="act" data-act="run" title="Run the background removal again">re-run</button>
        <button class="act" data-act="undo" disabled title="Undo the last brush stroke (Ctrl+Z)">undo</button>
        <button class="act" data-act="big" title="Show the result large, for detailed touch-ups">enlarge</button>
        <button class="act" data-act="save" disabled>download PNG</button>
        <button class="act" data-act="remove">✕</button>
      </span>
    </div>
    <div class="views">
      <div class="view orig"><span>original</span><canvas></canvas></div>
      <div class="view out"><span>result</span><canvas></canvas><div class="ring"></div></div>
    </div>`;
  el.querySelector('.name').textContent = `${name} · ${bitmap.width}×${bitmap.height}`;
  const [orig, out] = el.querySelectorAll('canvas');
  orig.width = bitmap.width; orig.height = bitmap.height;
  const octx = orig.getContext('2d', { willReadFrequently: true });
  octx.drawImage(bitmap, 0, 0);
  out.width = bitmap.width; out.height = bitmap.height;
  Object.assign(item, {
    el, orig, out,
    origData: octx.getImageData(0, 0, bitmap.width, bitmap.height),
    base: null,                                    // cutout from the last run
    erase: new Uint8Array(bitmap.width * bitmap.height),   // brush: 0-255 how much rubbed out
    restore: new Uint8Array(bitmap.width * bitmap.height), // brush: 0-255 how much painted back
    history: [],                                   // undo steps (changed regions only)
    box: null,                                     // crop box shown in the result canvas
  });

  el.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    const act = btn?.dataset.act;
    if (act === 'run') processItems([item]);
    if (act === 'undo') undo(item);
    if (act === 'big') {
      const big = el.classList.toggle('big');
      btn.textContent = big ? 'shrink' : 'enlarge';
      if (big) el.scrollIntoView({ block: 'start' });
    }
    if (act === 'save') saveItem(item);
    if (act === 'remove') removeItem(item);
  });
  orig.addEventListener('click', (e) => pickColour(item, e));
  attachBrush(item);

  applyPreviewBg(el);
  els.list.append(el);
  items.push(item);
}

function removeItem(item) {
  item.el.remove();
  item.bitmap.close?.();
  items = items.filter((i) => i !== item);
  if (selected === item) selected = null;
  if (lastEdited === item) lastEdited = null;
  showPick();
  updateButtons();
}

els.file.addEventListener('change', () => { addFiles(els.file.files); els.file.value = ''; });
els.drop.addEventListener('dragover', (e) => { e.preventDefault(); els.drop.classList.add('over'); });
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('over'));
els.drop.addEventListener('drop', (e) => {
  e.preventDefault(); e.stopPropagation(); els.drop.classList.remove('over');
  addFiles(e.dataTransfer.files);
});
// Dropping anywhere on the page shouldn't navigate away to the image.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); addFiles(e.dataTransfer.files); });
window.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile());
  addFiles(files);
});

// ---------- controls ----------

document.querySelectorAll('.mode').forEach((btn) => btn.addEventListener('click', () => {
  mode = btn.dataset.mode;
  document.querySelectorAll('.mode').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  els.paperControls.hidden = mode !== 'paper';
  // Paper mode is instant, so switching to it shows results straight away.
  if (mode === 'paper' && items.length && !busy) processItems(items);
}));

let paperTimer;
for (const input of [els.tol, els.soft, els.edgesOnly]) {
  input.addEventListener('input', () => {
    els.tolOut.textContent = els.tol.value;
    els.softOut.textContent = els.soft.value;
    clearTimeout(paperTimer);
    paperTimer = setTimeout(() => {
      const paperItems = items.filter((i) => i.resultMode === 'paper');
      if (paperItems.length && !busy) processItems(paperItems, 'paper');
    }, 60);
  });
}
els.crop.addEventListener('change', () => items.forEach(render));
els.darkPreview.addEventListener('change', () => items.forEach((i) => applyPreviewBg(i.el)));
els.runAll.addEventListener('click', () => processItems(items));
els.saveAll.addEventListener('click', saveAll);
els.clear.addEventListener('click', () => { [...items].forEach(removeItem); setStatus(''); });

function applyPreviewBg(el) {
  el.querySelector('.view.out').classList.toggle('dark', els.darkPreview.checked);
}

function updateButtons() {
  els.runAll.disabled = busy || !items.length;
  els.clear.disabled = busy || !items.length;
  els.saveAll.disabled = busy || !items.some((i) => i.result);
  for (const i of items) {
    i.el.querySelector('[data-act=save]').disabled = busy || !i.result;
    i.el.querySelector('[data-act=run]').disabled = busy;
    i.el.querySelector('[data-act=undo]').disabled = !i.history.length;
  }
  $('brushBar').hidden = !items.some((i) => i.result);
}

function setStatus(html, isError = false) {
  els.status.innerHTML = html;
  els.status.classList.toggle('err', isError);
}

// ---------- processing ----------

async function processItems(list, forceMode = mode) {
  if (busy || !list.length) return;
  busy = true; updateButtons();
  try {
    for (let n = 0; n < list.length; n++) {
      const item = list[n];
      if (!items.includes(item)) continue;
      item.el.classList.add('sel');
      if (forceMode === 'ai') {
        setStatus(`AI cutout ${n + 1} of ${list.length}…`);
        await nextFrame();
        item.base = await aiCutout(item, list.length > 1 ? `${n + 1}/${list.length}` : '');
      } else {
        item.base = paperCutout(item);
      }
      item.resultMode = forceMode;
      item.el.classList.remove('sel');
      // Brush touch-ups are kept and laid over the new cutout.
      item.result ??= new ImageData(item.base.width, item.base.height);
      compose(item, 0, 0, item.base.width, item.base.height);
      render(item);
    }
    setStatus(forceMode === 'ai'
      ? `Done. Check the edges, then download. Lines missing on a drawing? Try “scan · paper remover”.`
      : `Done. Adjust the sliders until the edge looks clean, then download.`);
  } catch (err) {
    console.error(err);
    setStatus(`Something went wrong: ${escapeHtml(err.message || String(err))}`, true);
  } finally {
    items.forEach((i) => i.el.classList.remove('sel'));
    busy = false; updateButtons();
  }
}

// --- AI mode ---

let libPromise;
function loadLib() {
  libPromise ??= import('./vendor/bgremoval.js').catch((e) => { libPromise = null; throw e; });
  return libPromise;
}

async function aiCutout(item, counter) {
  const { removeBackground } = await loadLib();
  const blob = await new Promise((res) => item.orig.toBlob(res, 'image/png'));
  const resultBlob = await removeBackground(blob, {
    publicPath: new URL('./data/', location.href).href,
    model: 'medium',
    proxyToWorker: false,
    output: { format: 'image/png' },
    progress: (key, current, total) => {
      if (key.startsWith('fetch:') && total > 1e6) {
        setStatus(`Downloading the AI model (first time only) <progress max="${total}" value="${current}"></progress> ${Math.round(current / 1e6)} / ${Math.round(total / 1e6)} MB`);
      } else if (key.startsWith('compute')) {
        setStatus(`Working on it ${counter}… (big images take a few seconds)`);
      }
    },
  });
  const bmp = await createImageBitmap(resultBlob);
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  return ctx.getImageData(0, 0, bmp.width, bmp.height);
}

// --- paper mode ---

function paperCutout(item) {
  const { width: w, height: h } = item.orig;
  const d = item.origData.data;
  const bg = item.pick || borderColour(d, w, h);
  const tol = +els.tol.value;
  const soft = +els.soft.value;
  const reach = tol + soft;

  // Distance of every pixel from the background colour.
  const dist = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const dr = d[i] - bg[0], dg = d[i + 1] - bg[1], db = d[i + 2] - bg[2];
    dist[p] = Math.sqrt(dr * dr + dg * dg + db * db);
  }

  // Which pixels count as background: everything close enough in colour,
  // or (default) only the close pixels connected to the image border, so
  // white fills inside a drawing are kept.
  let isBg;
  if (els.edgesOnly.checked) {
    isBg = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);
    let head = 0, tail = 0;
    const seed = (p) => { if (!isBg[p] && dist[p] <= reach) { isBg[p] = 1; queue[tail++] = p; } };
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (head < tail) {
      const p = queue[head++], x = p % w;
      if (x > 0) seed(p - 1);
      if (x < w - 1) seed(p + 1);
      if (p >= w) seed(p - w);
      if (p < w * (h - 1)) seed(p + w);
    }
  }

  const out = new ImageData(w, h);
  const o = out.data;
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    let a = 1;
    if (!isBg || isBg[p]) {
      const t = dist[p];
      a = t <= tol ? 0 : t >= reach ? 1 : (t - tol) / soft;
    }
    if (a > 0 && a < 1) {
      // Remove the background colour mixed into edge pixels, so dark lines
      // don't keep a pale halo when placed on a new background.
      for (let c = 0; c < 3; c++) {
        o[i + c] = clamp255((d[i + c] - bg[c] * (1 - a)) / a);
      }
    } else {
      o[i] = d[i]; o[i + 1] = d[i + 1]; o[i + 2] = d[i + 2];
    }
    o[i + 3] = Math.round(a * d[i + 3]);
  }
  if (item === selected || !selected) { selected = item; showPick(bg); }
  return out;
}

// Median colour of the outermost pixels: a good guess for paper or a flat backdrop.
function borderColour(d, w, h) {
  const rs = [], gs = [], bs = [];
  const take = (x, y) => { const i = (y * w + x) * 4; rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]); };
  const stepX = Math.max(1, Math.floor(w / 200)), stepY = Math.max(1, Math.floor(h / 200));
  for (let x = 0; x < w; x += stepX) { take(x, 0); take(x, h - 1); }
  for (let y = 0; y < h; y += stepY) { take(0, y); take(w - 1, y); }
  const med = (a) => a.sort((m, n) => m - n)[a.length >> 1];
  return [med(rs), med(gs), med(bs)];
}

function pickColour(item, e) {
  const r = item.orig.getBoundingClientRect();
  // The canvas is scaled with object-fit: contain, so work out where the
  // image actually sits inside the box.
  const scale = Math.min(r.width / item.orig.width, r.height / item.orig.height);
  const offX = (r.width - item.orig.width * scale) / 2;
  const offY = (r.height - item.orig.height * scale) / 2;
  const x = Math.floor((e.clientX - r.left - offX) / scale);
  const y = Math.floor((e.clientY - r.top - offY) / scale);
  if (x < 0 || y < 0 || x >= item.orig.width || y >= item.orig.height) return;
  const i = (y * item.orig.width + x) * 4, px = item.origData.data;
  item.pick = [px[i], px[i + 1], px[i + 2]];
  selected = item;
  if (mode !== 'paper') document.querySelector('.mode[data-mode=paper]').click();
  else if (!busy) processItems([item], 'paper');
}

function showPick(bg) {
  const colour = bg || selected?.pick;
  if (!colour) { els.bgSwatch.style.background = 'transparent'; els.bgLabel.textContent = 'auto (from the edges)'; return; }
  els.bgSwatch.style.background = `rgb(${colour.join(',')})`;
  els.bgLabel.textContent = selected?.pick ? `picked rgb(${colour.join(', ')})` : `auto: rgb(${colour.join(', ')})`;
}

// ---------- showing + saving ----------

function cropBox(img) {
  const { width: w, height: h, data } = img;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w, h };
  const pad = 2;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function render(item) {
  if (!item.result) return;
  const box = els.crop.checked ? cropBox(item.result) : { x: 0, y: 0, w: item.result.width, h: item.result.height };
  item.box = box;
  item.out.width = box.w; item.out.height = box.h;
  item.out.getContext('2d').putImageData(item.result, -box.x, -box.y);
}

// ---------- touch-up brush ----------
//
// The brush never changes the cutout itself. It paints into two masks per
// image (erase, restore), and compose() lays them over the cutout. That
// way re-running the removal or moving a slider keeps your touch-ups.

let tool = 'off';
let lastEdited = null;

document.querySelectorAll('.tool').forEach((btn) => btn.addEventListener('click', () => {
  tool = btn.dataset.tool;
  document.querySelectorAll('.tool').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  document.body.classList.toggle('brushing', tool !== 'off');
}));
$('brushSize').addEventListener('input', () => { $('brushOut').textContent = $('brushSize').value; });
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && lastEdited && !e.target.matches('input')) {
    e.preventDefault();
    undo(lastEdited);
  }
});

// Rebuild result pixels in a rectangle from: cutout + restore + erase.
function compose(item, x0, y0, x1, y1) {
  const w = item.base.width;
  const b = item.base.data, o = item.origData.data, r = item.result.data;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = y * w + x, i = p * 4;
      const rs = item.restore[p] / 255, er = item.erase[p] / 255;
      let a = b[i + 3];
      if (rs > 0) {
        a += (o[i + 3] - a) * rs;
        r[i] = b[i] + (o[i] - b[i]) * rs;
        r[i + 1] = b[i + 1] + (o[i + 1] - b[i + 1]) * rs;
        r[i + 2] = b[i + 2] + (o[i + 2] - b[i + 2]) * rs;
      } else {
        r[i] = b[i]; r[i + 1] = b[i + 1]; r[i + 2] = b[i + 2];
      }
      r[i + 3] = a * (1 - er);
    }
  }
}

function attachBrush(item) {
  const canvas = item.out;
  const ring = item.el.querySelector('.ring');
  let stroke = null;   // { before: {erase, restore}, x0, y0, x1, y1, lastX, lastY }

  // Screen position -> full-image pixel position (the canvas is scaled to
  // fit, letterboxed by object-fit: contain, and maybe cropped).
  const toImage = (e) => {
    const rect = canvas.getBoundingClientRect();
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const offX = (rect.width - canvas.width * scale) / 2;
    const offY = (rect.height - canvas.height * scale) / 2;
    return {
      x: (e.clientX - rect.left - offX) / scale + item.box.x,
      y: (e.clientY - rect.top - offY) / scale + item.box.y,
      scale, rect,
    };
  };

  const moveRing = (e) => {
    if (!item.box) return;
    const { scale, rect } = toImage(e);
    const size = +$('brushSize').value;
    const parent = ring.parentElement.getBoundingClientRect();
    Object.assign(ring.style, {
      width: `${size}px`, height: `${size}px`,
      left: `${e.clientX - parent.left}px`, top: `${e.clientY - parent.top}px`,
    });
    return { scale, rect };
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (tool === 'off' || !item.result || busy) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const { x, y } = toImage(e);
    stroke = {
      before: { erase: item.erase.slice(), restore: item.restore.slice() },
      x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, lastX: x, lastY: y,
      line: null,
    };
    if (e.shiftKey) {
      // Straight line from where you pressed. (If you don't drag, it
      // becomes a Shift+click on release: see end().)
      stroke.line = { ax: x, ay: y, sx: e.clientX, sy: e.clientY, moved: false };
      dab(x, y, e);
    } else {
      dab(x, y, e);
    }
    stroke.lastX = x; stroke.lastY = y;
  });
  canvas.addEventListener('pointermove', (e) => {
    moveRing(e);
    if (!stroke) return;
    const { x, y } = toImage(e);
    if (stroke.line) {
      // A few screen pixels of wobble still counts as a click.
      if (Math.hypot(e.clientX - stroke.line.sx, e.clientY - stroke.line.sy) > 4) stroke.line.moved = true;
      // The line follows the pointer: undo this stroke so far, redraw it.
      revertStroke();
      paintLine(stroke.line.ax, stroke.line.ay, x, y, e);
    } else {
      paintLine(stroke.lastX, stroke.lastY, x, y, e);
    }
    stroke.lastX = x; stroke.lastY = y;
  });
  const end = (e) => {
    if (!stroke) return;
    // Shift+click (no drag): join on from where the last stroke ended.
    if (stroke.line && !stroke.line.moved && item.lastEnd) {
      revertStroke();
      paintLine(item.lastEnd.x, item.lastEnd.y, stroke.lastX, stroke.lastY, e);
    }
    item.lastEnd = { x: stroke.lastX, y: stroke.lastY };
    saveHistory(item, stroke);
    stroke = null;
    lastEdited = item;
    if (els.crop.checked) render(item);   // the subject's outline may have changed
    updateButtons();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  // Brush size is set in screen pixels, so it feels the same at any zoom.
  const brushRadius = (e) => (+$('brushSize').value / 2) / toImage(e).scale;

  // Dabs spaced a third of the brush apart, so lines come out smooth
  // rather than as a row of dots.
  function paintLine(ax, ay, bx, by, e) {
    const r = brushRadius(e);
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(1, r / 3)));
    for (let s = 0; s <= steps; s++) {
      dab(ax + (bx - ax) * s / steps, ay + (by - ay) * s / steps, e);
    }
  }

  // Put the masks back to how they were before this stroke began.
  function revertStroke() {
    const { x0, y0, x1, y1, before } = stroke;
    if (x1 < 0) return;
    const w = item.base.width;
    for (let y = y0; y < y1; y++) {
      item.erase.set(before.erase.subarray(y * w + x0, y * w + x1), y * w + x0);
      item.restore.set(before.restore.subarray(y * w + x0, y * w + x1), y * w + x0);
    }
    compose(item, x0, y0, x1, y1);
    item.out.getContext('2d').putImageData(item.result, -item.box.x, -item.box.y, x0, y0, x1 - x0, y1 - y0);
  }

  function dab(cx, cy, e) {
    const R = brushRadius(e);
    const w = item.base.width, h = item.base.height;
    const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(w, Math.ceil(cx + R) + 1);
    const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(h, Math.ceil(cy + R) + 1);
    if (x0 >= x1 || y0 >= y1) return;
    const [add, sub] = tool === 'erase' ? [item.erase, item.restore] : [item.restore, item.erase];
    const hard = R * 0.6;   // solid centre, soft outer 40%
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (d > R) continue;
        const s = d <= hard ? 1 : 1 - (d - hard) / (R - hard);
        const p = y * w + x;
        const v = Math.round(s * 255);
        if (v > add[p]) add[p] = v;
        sub[p] = Math.round(sub[p] * (1 - s));
      }
    }
    compose(item, x0, y0, x1, y1);
    const bx = item.box;
    item.out.getContext('2d').putImageData(item.result, -bx.x, -bx.y, x0, y0, x1 - x0, y1 - y0);
    stroke.x0 = Math.min(stroke.x0, x0); stroke.y0 = Math.min(stroke.y0, y0);
    stroke.x1 = Math.max(stroke.x1, x1); stroke.y1 = Math.max(stroke.y1, y1);
  }
}

// Keep only the changed rectangle of each stroke, to save memory.
function saveHistory(item, stroke) {
  if (stroke.x1 < 0) return;
  const { x0, y0, x1, y1 } = stroke;
  const w = item.base.width, rw = x1 - x0;
  const erase = new Uint8Array(rw * (y1 - y0)), restore = new Uint8Array(rw * (y1 - y0));
  for (let y = y0; y < y1; y++) {
    erase.set(stroke.before.erase.subarray(y * w + x0, y * w + x1), (y - y0) * rw);
    restore.set(stroke.before.restore.subarray(y * w + x0, y * w + x1), (y - y0) * rw);
  }
  item.history.push({ x0, y0, x1, y1, erase, restore });
  if (item.history.length > 40) item.history.shift();
}

function undo(item) {
  const step = item.history.pop();
  if (!step || !item.result) return;
  const { x0, y0, x1, y1, erase, restore } = step;
  const w = item.base.width, rw = x1 - x0;
  for (let y = y0; y < y1; y++) {
    item.erase.set(erase.subarray((y - y0) * rw, (y - y0 + 1) * rw), y * w + x0);
    item.restore.set(restore.subarray((y - y0) * rw, (y - y0 + 1) * rw), y * w + x0);
  }
  compose(item, x0, y0, x1, y1);
  render(item);
  updateButtons();
}

function outName(name) {
  return name.replace(/\.[^.]+$/, '') + '-nobg.png';
}

async function saveItem(item) {
  const blob = await new Promise((res) => item.out.toBlob(res, 'image/png'));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = outName(item.name);
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function saveAll() {
  for (const item of items.filter((i) => i.result)) {
    await saveItem(item);
    await new Promise((r) => setTimeout(r, 300)); // browsers block rapid-fire downloads
  }
}

// ---------- helpers ----------

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
// Give the browser a moment to paint the status line before heavy work.
// (Not requestAnimationFrame: it never fires while the tab is in the background.)
const nextFrame = () => new Promise((r) => setTimeout(r, 50));
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
