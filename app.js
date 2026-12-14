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
  despeck: $('despeck'), speckSize: $('speckSize'), speckOut: $('speckOut'), speckSizeBox: $('speckSizeBox'),
  olOn: $('olOn'), olControls: $('olControls'), olThick: $('olThick'), olThickOut: $('olThickOut'),
  olCut: $('olCut'), olCustom: $('olCustom'),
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
  if (!busy) setStatus(`${items.length} image${items.length === 1 ? '' : 's'} ready below ↓ Press “remove backgrounds”.`);
}

function addItem(name, bitmap) {
  const item = { id: nextId++, name, bitmap, result: null, resultMode: null, pick: null };
  const el = document.createElement('div');
  el.className = 'item';
  el.innerHTML = `
    <div class="head">
      <span class="name"></span>
      <span class="bar" style="margin:0">
        <button class="act" data-act="crop" title="Choose which part of the photo to use (the background removal runs again)">crop photo</button>
        <button class="act" data-act="cropResult" disabled title="Trim the finished cutout. Your touch-ups are kept.">crop result</button>
        <button class="act" data-act="run" title="Run the background removal again">re-run</button>
        <button class="act" data-act="undo" disabled title="Undo the last brush stroke (Ctrl+Z)">undo</button>
        <button class="act" data-act="big" title="Show the result large, for detailed touch-ups">enlarge</button>
        <button class="act" data-act="save" disabled>download PNG</button>
        <button class="act" data-act="remove">✕</button>
      </span>
    </div>
    <div class="cropbar" hidden>
      <span class="croplbl"></span>
      <button class="act go" data-crop="apply">apply crop</button>
      <button class="act" data-crop="full">whole picture</button>
      <button class="act" data-crop="cancel">cancel</button>
      <span class="cropwarn" hidden></span>
    </div>
    <div class="views">
      <div class="view orig"><span>original</span><canvas></canvas>${CROPBOX}</div>
      <div class="view out"><span>result</span><canvas></canvas><div class="ring"></div><button class="act fit" hidden title="Show the whole picture again">fit</button>${CROPBOX}</div>
    </div>`;
  const [orig, out] = el.querySelectorAll('canvas');
  Object.assign(item, { el, orig, out });
  setWorkImage(item, null);

  el.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    const act = btn?.dataset.act;
    if (act === 'crop') item.startCrop('photo');
    if (act === 'cropResult') item.startCrop('result');
    if (act === 'run') processItems([item]);
    if (act === 'undo') undo(item);
    if (act === 'big') {
      const big = el.classList.toggle('big');
      btn.textContent = big ? 'shrink' : 'enlarge';
      if (big) el.scrollIntoView({ block: 'start' });
      item.applyZoom();
    }
    if (act === 'save') saveItem(item);
    if (act === 'remove') removeItem(item);
  });
  orig.addEventListener('click', (e) => { if (!item.cropping) pickColour(item, e); });
  attachBrush(item);
  attachCrop(item);

  applyPreviewBg(el);
  els.list.append(el);
  items.push(item);
}

// The working image is the part of the picture everything else uses:
// the whole picture, or the crop rectangle (in picture pixels). Changing
// it starts that image afresh: the old cutout and touch-ups no longer fit.
function setWorkImage(item, rect) {
  const { bitmap } = item;
  const r = rect || { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
  item.crop = rect;
  drawWork(item);
  item.origData = item.orig.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, r.w, r.h);
  Object.assign(item, {
    raw: null,                          // cutout from the last run
    base: null,                         // the same, with tiny specks removed
    result: null,                       // base + brush touch-ups: what you see and download
    erase: new Uint8Array(r.w * r.h),   // brush: 0-255 how much rubbed out
    restore: new Uint8Array(r.w * r.h), // brush: 0-255 how much painted back
    history: [],                        // undo steps (changed regions only)
    lastEnd: null,
    view: null,                         // how the result canvas maps to the image (see render)
    outCrop: null,                      // "crop result" rectangle, in working-image pixels
  });
  item.out.width = r.w; item.out.height = r.h;   // (also clears it)
  item.resetZoom?.();
  item.el.querySelector('.name').textContent = rect
    ? `${item.name} · ${r.w}×${r.h} (cropped from ${bitmap.width}×${bitmap.height})`
    : `${item.name} · ${r.w}×${r.h}`;
}

// Show the working image in the "original" view.
function drawWork(item) {
  const { bitmap } = item;
  const r = item.crop || { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
  item.orig.width = r.w; item.orig.height = r.h;
  item.orig.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
}

// ---------- crop ----------
//
// Two kinds, chosen with the picture's buttons:
//   photo  - which part of the photo to use. Shown on the original; the
//            background removal runs again on the new part.
//   result - trims the finished cutout. Shown on the result; nothing is
//            re-run and brush touch-ups are kept.
// Crop mode shows the picture large with a box on it. Drag the handles to
// resize, inside the box to move it, or outside to draw a new one. Works
// with a mouse or a finger. The apply / cancel buttons sit just under the
// picture's own buttons, where they can't be missed.

const CROPBOX = '<div class="cropbox" hidden><i data-h="nw"></i><i data-h="n"></i><i data-h="ne"></i><i data-h="e"></i><i data-h="se"></i><i data-h="s"></i><i data-h="sw"></i><i data-h="w"></i></div>';

function attachCrop(item) {
  const bar = item.el.querySelector('.cropbar');
  const label = bar.querySelector('.croplbl');
  const applyBtn = bar.querySelector('[data-crop=apply]');
  const warnLine = bar.querySelector('.cropwarn');
  const parts = {
    photo: { view: item.el.querySelector('.view.orig'), canvas: item.orig },
    result: { view: item.el.querySelector('.view.out'), canvas: item.out },
  };
  for (const p of Object.values(parts)) p.box = p.view.querySelector('.cropbox');

  let kind = null;    // which crop is open: 'photo' | 'result'
  let draft = null;   // crop being edited, in picture pixels
  let drag = null;
  // Asking first is done on the page, not with a pop-up: some in-app
  // browsers (social apps, embedded viewers) answer pop-ups with Cancel
  // without showing them.
  let warned = false;
  const setWarned = (on, text = '') => {
    warned = on;
    warnLine.hidden = !on;
    warnLine.textContent = text;
    applyBtn.textContent = on ? 'yes, apply crop' : 'apply crop';
  };

  // Size of the picture being cropped: the whole photo, or the cutout.
  const W = () => (kind === 'photo' ? item.bitmap.width : item.result.width);
  const H = () => (kind === 'photo' ? item.bitmap.height : item.result.height);
  const full = () => ({ x: 0, y: 0, w: W(), h: H() });
  const current = () => (kind === 'photo' ? item.crop : item.outCrop);

  // Where the picture sits inside the canvas box (object-fit: contain).
  const fit = () => {
    const r = parts[kind].canvas.getBoundingClientRect();
    const s = Math.min(r.width / W(), r.height / H());
    return { r, s, ox: (r.width - W() * s) / 2, oy: (r.height - H() * s) / 2 };
  };
  const toPicture = (e) => {
    const { r, s, ox, oy } = fit();
    return {
      x: Math.min(W(), Math.max(0, (e.clientX - r.left - ox) / s)),
      y: Math.min(H(), Math.max(0, (e.clientY - r.top - oy) / s)),
    };
  };
  const layout = () => {
    if (!kind) return;
    const { r, s, ox, oy } = fit();
    const v = parts[kind].view.getBoundingClientRect();
    Object.assign(parts[kind].box.style, {
      left: `${r.left - v.left + ox + draft.x * s}px`,
      top: `${r.top - v.top + oy + draft.y * s}px`,
      width: `${draft.w * s}px`,
      height: `${draft.h * s}px`,
    });
  };
  window.addEventListener('resize', layout);

  item.startCrop = (which) => {
    if (busy || item.cropping) return;
    if (which === 'result' && !item.result) return;
    kind = which;
    item.cropping = which;
    item.el.classList.add('cropping', `cropping-${which}`);
    if (which === 'photo') {
      // Show the whole photo while choosing.
      item.orig.width = W(); item.orig.height = H();
      item.orig.getContext('2d').drawImage(item.bitmap, 0, 0);
      label.textContent = 'crop photo: drag a box round the part you want.';
    } else {
      // Show the whole cutout, without trimming or outline, while choosing.
      item.resetZoom();
      render(item, { raw: true });
      label.textContent = 'crop result: drag a box round the part you want. Your touch-ups are kept.';
    }
    draft = current() ? { ...current() } : full();
    setWarned(false);
    parts[which].box.hidden = false; bar.hidden = false;
    updateButtons();   // (first: it hides the brush bar, which moves the page)
    item.el.scrollIntoView({ block: 'start' });
    requestAnimationFrame(layout);
  };

  const close = () => {
    setWarned(false);
    parts[kind].box.hidden = true; bar.hidden = true;
    item.el.classList.remove('cropping', `cropping-${kind}`);
    item.cropping = false;
    kind = null;
    drag = null;
  };

  const finish = (apply) => {
    if (!kind) return;
    const was = kind;
    let rect = null;
    if (apply) {
      rect = {
        x: Math.round(draft.x), y: Math.round(draft.y),
        w: Math.max(1, Math.round(draft.w)), h: Math.max(1, Math.round(draft.h)),
      };
      if (rect.x === 0 && rect.y === 0 && rect.w === W() && rect.h === H()) rect = null;
      if (JSON.stringify(rect) === JSON.stringify(current())) apply = false;
      else if (was === 'photo' && (item.history.length || item.outCrop) && !warned) {
        // Second press applies.
        setWarned(true, item.history.length
          ? 'this clears your brush touch-ups on this picture'
          : 'this clears your result crop on this picture');
        return;
      }
    }
    close();
    if (was === 'photo') {
      if (apply) {
        const runMode = item.resultMode;
        setWorkImage(item, rect);
        updateButtons();
        // Had a result before: make a new one for the cropped picture.
        if (runMode) processItems([item], runMode);
      } else {
        drawWork(item);
        updateButtons();
      }
    } else {
      if (apply) item.outCrop = rect;
      render(item);
      updateButtons();
    }
  };

  bar.addEventListener('click', (e) => {
    const act = e.target.closest('button')?.dataset.crop;
    if (act === 'apply') finish(true);
    if (act === 'cancel') finish(false);
    if (act === 'full') { draft = full(); setWarned(false); layout(); }
  });

  for (const [which, { view }] of Object.entries(parts)) {
    view.addEventListener('pointerdown', (e) => {
      if (kind !== which) return;
      e.preventDefault();
      setWarned(false);   // the box is changing: ask again before applying
      view.setPointerCapture(e.pointerId);
      const p = toPicture(e);
      const handle = e.target.dataset?.h;
      // While the box is still the whole picture there's nowhere to move it,
      // so a drag anywhere draws a new box.
      const whole = draft.w >= W() - 1 && draft.h >= H() - 1;
      if (handle) {
        drag = { kind: 'resize', handle, start: { ...draft } };
      } else if (!whole && p.x > draft.x && p.x < draft.x + draft.w && p.y > draft.y && p.y < draft.y + draft.h) {
        drag = { kind: 'move', px: p.x, py: p.y, start: { ...draft } };
      } else {
        drag = { kind: 'new', ax: p.x, ay: p.y, start: { ...draft } };
      }
    });

    view.addEventListener('pointermove', (e) => {
      if (!drag || kind !== which) return;
      const p = toPicture(e);
      const min = 24 / fit().s;   // smallest box: about a fingertip on screen
      const st = drag.start;
      if (drag.kind === 'move') {
        draft.x = Math.min(W() - st.w, Math.max(0, st.x + p.x - drag.px));
        draft.y = Math.min(H() - st.h, Math.max(0, st.y + p.y - drag.py));
      } else if (drag.kind === 'new') {
        draft = {
          x: Math.min(drag.ax, p.x), y: Math.min(drag.ay, p.y),
          w: Math.abs(p.x - drag.ax), h: Math.abs(p.y - drag.ay),
        };
      } else {
        const h = drag.handle;
        let x0 = st.x, y0 = st.y, x1 = st.x + st.w, y1 = st.y + st.h;
        if (h.includes('w')) x0 = Math.min(p.x, x1 - min);
        if (h.includes('e')) x1 = Math.max(p.x, x0 + min);
        if (h.includes('n')) y0 = Math.min(p.y, y1 - min);
        if (h.includes('s')) y1 = Math.max(p.y, y0 + min);
        draft = { x: Math.max(0, x0), y: Math.max(0, y0), w: 0, h: 0 };
        draft.w = Math.min(W(), x1) - draft.x;
        draft.h = Math.min(H(), y1) - draft.y;
      }
      layout();
    });

    const endDrag = () => {
      if (!drag || kind !== which) return;
      // A tap outside the box (no real drag) keeps the box you had.
      const min = 24 / fit().s;
      if (draft.w < min || draft.h < min) draft = drag.start;
      drag = null;
      layout();
    };
    view.addEventListener('pointerup', endDrag);
    view.addEventListener('pointercancel', endDrag);
  }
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

// ---------- "Really free? What's the catch?" ----------
//
// A pop-up, so the explanation doesn't crowd the page. Closes with its
// buttons, Esc, a tap outside it, or the phone's back button: back mustn't
// leave the page, or the pictures people are working on would be lost.

{
  const dlg = $('whyFree');
  const open = () => {
    if (dlg.open) return;
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
    dlg.scrollTop = 0;
    history.pushState({ whyFree: true }, '');
  };
  const close = () => { if (dlg.close) dlg.close(); else { dlg.removeAttribute('open'); dlg.dispatchEvent(new Event('close')); } };
  $('whyFreeOpen').addEventListener('click', open);
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) close();
    else if (e.target === dlg) {
      // A tap on the dark area outside lands on the dialog itself.
      const r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
    }
  });
  // However it was closed, drop the history step it added.
  dlg.addEventListener('close', () => { if (history.state?.whyFree) history.back(); });
  window.addEventListener('popstate', () => { if (dlg.open) close(); });
}

{
  const dlg = $('metaInfo');
  const open = () => {
    if (dlg.open) return;
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
    dlg.scrollTop = 0;
    history.pushState({ metaInfo: true }, '');
  };
  const close = () => { if (dlg.close) dlg.close(); else { dlg.removeAttribute('open'); dlg.dispatchEvent(new Event('close')); } };
  $('metaInfoOpen').addEventListener('click', open);
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) close();
    else if (e.target === dlg) {
      const r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
    }
  });
  dlg.addEventListener('close', () => { if (history.state?.metaInfo) history.back(); });
  window.addEventListener('popstate', () => { if (dlg.open) close(); });
}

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

let speckTimer;
function speckChanged() {
  els.speckSizeBox.hidden = !els.despeck.checked;
  els.speckOut.textContent = `${els.speckSize.value}%`;
  clearTimeout(speckTimer);
  speckTimer = setTimeout(() => {
    let removed = 0;
    for (const item of items) {
      if (!item.raw) continue;
      item.base = despeckle(item.raw);
      removed += item.base.specks || 0;
      compose(item, 0, 0, item.base.width, item.base.height);
      render(item);
    }
    if (!busy && items.some((i) => i.raw)) {
      setStatus(els.despeck.checked ? `Removed ${removed} tiny speck${removed === 1 ? '' : 's'}.` : 'Speck removal off.');
    }
  }, 120);
}
els.despeck.addEventListener('input', speckChanged);
els.speckSize.addEventListener('input', speckChanged);

// Remove stray blobs: groups of touching visible pixels much smaller than
// the biggest one. Returns a copy; the original cutout is kept so the
// setting can be changed or turned off later.
function despeckle(src) {
  const { width: w, height: h } = src;
  const out = new ImageData(new Uint8ClampedArray(src.data), w, h);
  out.specks = 0;
  if (!els.despeck.checked) return out;
  const d = out.data, N = w * h;
  const label = new Int32Array(N);     // 0 = not visited / transparent
  const queue = new Int32Array(N);
  const sizes = [0];
  for (let start = 0; start < N; start++) {
    if (label[start] || d[start * 4 + 3] <= 24) continue;
    const id = sizes.length;
    let head = 0, tail = 0;
    label[start] = id; queue[tail++] = start;
    while (head < tail) {
      const p = queue[head++], x = p % w, y = (p - x) / w;
      // 8 neighbours, so diagonal pixels count as touching.
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w || (dx === 0 && dy === 0)) continue;
          const q = ny * w + nx;
          if (!label[q] && d[q * 4 + 3] > 24) { label[q] = id; queue[tail++] = q; }
        }
      }
    }
    sizes.push(tail);
  }
  let biggest = 0;   // (a loop, not Math.max(...sizes): a noisy image can have 100,000+ blobs)
  for (const n of sizes) if (n > biggest) biggest = n;
  const limit = biggest * (+els.speckSize.value / 100);
  const drop = sizes.map((n, id) => id > 0 && n < limit);
  out.specks = drop.filter(Boolean).length;
  if (!out.specks) return out;
  for (let p = 0; p < N; p++) if (drop[label[p]]) d[p * 4 + 3] = 0;
  return out;
}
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
  els.saveAll.disabled = busy || !items.some((i) => i.result) || items.some((i) => i.cropping);
  for (const i of items) {
    i.el.querySelector('[data-act=save]').disabled = busy || !i.result;
    i.el.querySelector('[data-act=save]').disabled ||= !!i.cropping;
    i.el.querySelector('[data-act=run]').disabled = busy || !!i.cropping;
    i.el.querySelector('[data-act=crop]').disabled = busy || !!i.cropping;
    i.el.querySelector('[data-act=cropResult]').disabled = busy || !!i.cropping || !i.result;
    i.el.querySelector('[data-act=big]').disabled = !!i.cropping;
    i.el.querySelector('[data-act=undo]').disabled = !i.history.length || !!i.cropping;
  }
  // (hidden while cropping: no brushing then, and on a phone it would cover the crop buttons)
  $('brushBar').hidden = !items.some((i) => i.result) || items.some((i) => i.cropping);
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
      if (!items.includes(item) || item.cropping) continue;
      item.el.classList.add('sel');
      if (forceMode === 'ai') {
        setStatus(`AI cutout ${n + 1} of ${list.length}…`);
        await nextFrame();
        item.raw = await aiCutout(item, list.length > 1 ? `${n + 1}/${list.length}` : '');
      } else {
        item.raw = paperCutout(item);
      }
      item.base = despeckle(item.raw);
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
    setStatus(friendlyError(err), true);
  } finally {
    items.forEach((i) => i.el.classList.remove('sel'));
    busy = false; updateButtons();
  }
}

// --- AI mode ---

// (Only for browsers without the worker.) The library remembers its
// model loading, including a failed attempt, so after a failure we load a
// fresh copy of it (a new ?copy= makes the browser treat it as new).
let libPromise, libCopy = 0;
function loadLib() {
  libPromise ??= import(`./vendor/bgremoval.js?copy=${libCopy}`).catch((e) => { libPromise = null; throw e; });
  return libPromise;
}
function freshLib() { libPromise = null; libCopy++; }

async function aiCutout(item, counter) {
  // From the stored working image, not the on-screen canvas (which shows
  // the whole picture while the crop box is open).
  const blob = await new Promise((res) => toCanvas(item.origData).toBlob(res, 'image/png'));
  const status = reassure(counter);
  const onProgress = (key, current, total) => {
    if (key.startsWith('fetch:') && total > 1e6) status.download(current, total);
    else if (key.startsWith('compute')) status.working();
  };
  try {
    let resultBlob;
    try {
      resultBlob = await runInWorker(blob, onProgress);
    } catch (err) {
      if (err.message !== NO_WORKER) throw err;
      // Older browsers that can't run the background worker: do it on the
      // page as before (the page pauses while it works).
      const { removeBackground } = await loadLib();
      status.working();
      await nextFrame();
      try {
        resultBlob = await removeBackground(blob, {
          publicPath: DATA_URL(), model: 'medium', proxyToWorker: false,
          output: { format: 'image/png' }, progress: onProgress,
        });
      } catch (e) { freshLib(); throw e; }
    }
    const bmp = await createImageBitmap(resultBlob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height);
  } finally {
    status.stop();
  }
}

const DATA_URL = () => new URL('./data/', location.href).href;

// Say what went wrong and what to do, in plain words. The technical
// message stays at the end, small, for anyone helping out.
function friendlyError(err) {
  const raw = String(err?.message || err);
  let say;
  if (/fetch|network|load|resource|NetworkError|Failed to fetch/i.test(raw)) {
    say = "Couldn't download the AI model: the connection dropped or is very slow. Check you're online, then press “remove backgrounds” again. Anything already downloaded is kept.";
  } else if (/memory|allocation|RangeError|out of bounds/i.test(raw)) {
    say = "This picture is too big for this device's memory. Crop it to just the part you need (the “crop” button), or use a smaller photo, then try again.";
  } else {
    say = 'Something went wrong with that picture. Try again; if it keeps happening, try “scan · paper remover” or a different photo.';
  }
  return `${say}<br><span class="dim" style="font-size:11px">(${escapeHtml(raw.slice(0, 200))})</span>`;
}

// The AI runs in worker.js, a background thread, so the page doesn't
// freeze. The ?v= keeps a cached old worker from being used after an
// update (npm run stamp sets it).
const WORKER_URL = 'worker.js?v=b6777937d0';
const NO_WORKER = 'no-worker';
let worker = null, workerBroken = false, jobId = 0;

function runInWorker(blob, onProgress) {
  return new Promise((resolve, reject) => {
    if (!worker && !workerBroken) {
      try { worker = new Worker(new URL(WORKER_URL, location.href), { type: 'module' }); }
      catch { workerBroken = true; }
    }
    if (!worker) return reject(new Error(NO_WORKER));
    const w = worker, id = ++jobId;
    const cleanup = () => { w.removeEventListener('message', onMessage); w.removeEventListener('error', onError); };
    const onMessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.type === 'progress') onProgress(data.key, data.current, data.total);
      else if (data.type === 'done') { cleanup(); resolve(data.blob); }
      else if (data.type === 'error') {
        // The library remembers a failed model load, so a retry would fail
        // the same way. Start a fresh worker next time instead.
        cleanup(); w.terminate(); if (worker === w) worker = null;
        reject(new Error(data.message));
      }
    };
    // The worker itself couldn't load or crashed: fall back to the page.
    const onError = (e) => {
      e.preventDefault?.();
      cleanup();
      w.terminate();
      worker = null; workerBroken = true;
      reject(new Error(NO_WORKER));
    };
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onError);
    w.postMessage({ id, blob, publicPath: DATA_URL() });
  });
}

// The status line while the AI works: a running clock, and friendlier
// messages the longer it takes. Times come from the clock, not from
// counting ticks, so they're right even after you switch apps and back.
function reassure(counter) {
  const tag = counter ? ` ${counter}` : '';
  let stage = 'ready';            // ready -> (download ->) working
  let since = Date.now();         // when the current wait began
  let dl = null, lastDl = 0;
  const clock = () => {
    const s = Math.floor((Date.now() - since) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const show = () => {
    if (stage === 'download') {
      const quiet = Date.now() - lastDl > 20000;
      setStatus(`Downloading the AI model (first time only)${tag} <progress max="${dl.total}" value="${dl.current}"></progress> ${Math.round(dl.current / 1e6)} / ${Math.round(dl.total / 1e6)} MB`
        + (quiet ? '<br>The download has gone quiet. Is the connection slow or patchy? It carries on by itself when it can.' : ''));
      return;
    }
    const secs = (Date.now() - since) / 1000;
    let extra = '';
    if (secs > 180) extra = 'Nearly there, hopefully. If it ever seems stuck, crop to just the sticker first: smaller pictures are much quicker.';
    else if (secs > 90) extra = 'Still going. Older phones can take a couple of minutes. You can switch apps and come back; just keep this tab open.';
    else if (secs > 40) extra = 'This is taking a little minute. Thank you for your patience ♥';
    else if (secs > 15) extra = 'Still processing… big photos take a little while.';
    const what = stage === 'ready' ? 'Getting the AI ready' : 'Working on it';
    setStatus(`${what}${tag}… <span style="color:var(--fg)">${clock()}</span>${extra ? `<br>${extra}` : ''}`);
  };
  show();
  const timer = setInterval(show, 1000);
  return {
    download(current, total) {
      if (stage !== 'download') stage = 'download';
      dl = { current, total }; lastDl = Date.now();
      // Download finished: the clock restarts for the actual work.
      if (current >= total) { stage = 'ready'; since = Date.now(); }
      show();
    },
    working() {
      if (stage !== 'working') stage = 'working';
      show();
    },
    stop() { clearInterval(timer); },
  };
}

// --- paper mode ---

function paperCutout(item) {
  const { width: w, height: h } = item.origData;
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

function cropBox(img, region) {
  const { width: w, data } = img;
  const R = region || { x: 0, y: 0, w, h: img.height };
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = R.y; y < R.y + R.h; y++) {
    for (let x = R.x; x < R.x + R.w; x++) {
      if (data[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { ...R };
  const pad = 2;
  x0 = Math.max(R.x, x0 - pad); y0 = Math.max(R.y, y0 - pad);
  x1 = Math.min(R.x + R.w - 1, x1 + pad); y1 = Math.min(R.y + R.h - 1, y1 + pad);
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Draws the result into the visible canvas. item.view records how image
// pixels map onto it: the crop box (x, y, w, h), plus pad pixels of room
// all round for a sticker outline.
// raw: the whole cutout, with no crop or outline (shown while choosing a
// "crop result" rectangle).
function render(item, { raw = false } = {}) {
  if (!item.result) return;
  if (item.cropping === 'result' && !raw) return;   // redrawn when the crop is done
  const full = { x: 0, y: 0, w: item.result.width, h: item.result.height };
  const region = (!raw && item.outCrop) || full;
  const box = raw ? full : els.crop.checked ? cropBox(item.result, region) : region;

  // The cutout as a canvas, so it can be layered over the outline.
  item.subj ??= document.createElement('canvas');
  if (item.subj.width !== item.result.width || item.subj.height !== item.result.height) {
    item.subj.width = item.result.width; item.subj.height = item.result.height;
  }
  item.subj.getContext('2d').putImageData(item.result, 0, 0);

  const sticker = els.olOn.checked && !raw ? buildOutline(item.result, box) : null;
  const pad = sticker ? sticker.pad : 0;
  item.view = { ...box, pad, sticker };
  item.out.width = box.w + pad * 2; item.out.height = box.h + pad * 2;
  paintView(item, box.x, box.y, box.x + box.w, box.y + box.h);
  item.applyZoom?.();   // the size may have changed: keep the zoom in bounds
}

// Redraw part of the visible canvas (given in image pixels): outline at
// the bottom, the cutout on top, then the cut line.
function paintView(item, x0, y0, x1, y1) {
  const v = item.view, ctx = item.out.getContext('2d');
  const w = x1 - x0, h = y1 - y0;
  const cx = x0 - v.x + v.pad, cy = y0 - v.y + v.pad;
  if (!v.sticker) {
    ctx.putImageData(item.result, v.pad - v.x, v.pad - v.y, x0, y0, w, h);
    return;
  }
  if (x0 === v.x && y0 === v.y && w === v.w && h === v.h) {
    // Whole thing: include the outline's margin too.
    ctx.clearRect(0, 0, item.out.width, item.out.height);
    ctx.drawImage(v.sticker.outline, 0, 0);
  } else {
    ctx.clearRect(cx, cy, w, h);
    ctx.drawImage(v.sticker.outline, cx, cy, w, h, cx, cy, w, h);
  }
  item.subj.getContext('2d').putImageData(item.result, 0, 0, x0, y0, w, h);
  ctx.drawImage(item.subj, x0, y0, w, h, cx, cy, w, h);
  if (v.sticker.cut) {
    if (w === v.w && h === v.h) ctx.drawImage(v.sticker.cut, 0, 0);
    else ctx.drawImage(v.sticker.cut, cx, cy, w, h, cx, cy, w, h);
  }
}

// ---------- sticker outline ----------
//
// For every pixel, measure the exact distance to the nearest solid pixel
// of the design (a Euclidean distance transform). Everything closer than
// the chosen thickness becomes outline. Gaps inside the shape (between an
// arm and a body, say) are filled, so the result is one solid sticker
// with a single cut line around the outside.

let olColour = '#ffffff';

function buildOutline(result, box) {
  const longest = Math.max(box.w, box.h);
  const R = (+els.olThick.value / 100) * longest;
  const lw = els.olCut.checked ? Math.max(1.5, longest / 500) : 0;
  if (R === 0 && !lw) return null;
  const pad = Math.ceil(R + lw) + 2;
  const W = box.w + pad * 2, H = box.h + pad * 2, N = W * H;

  // Solid pixels of the design (at least half opaque).
  const solid = new Uint8Array(N), src = result.data, sw = result.width;
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      if (src[((box.y + y) * sw + box.x + x) * 4 + 3] >= 128) solid[(y + pad) * W + x + pad] = 1;
    }
  }
  const dist = distanceTransform(solid, W, H);

  // Outside = farther than R from the design AND reachable from the edge
  // of the canvas. Anything else (including enclosed gaps) is sticker.
  const outside = new Uint8Array(N), queue = new Int32Array(N);
  let head = 0, tail = 0;
  const seed = (p) => { if (!outside[p] && dist[p] > R) { outside[p] = 1; queue[tail++] = p; } };
  for (let x = 0; x < W; x++) { seed(x); seed((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { seed(y * W); seed(y * W + W - 1); }
  while (head < tail) {
    const p = queue[head++], x = p % W;
    if (x > 0) seed(p - 1);
    if (x < W - 1) seed(p + 1);
    if (p >= W) seed(p - W);
    if (p < N - W) seed(p + W);
  }

  const col = hexToRgb(olColour);
  let outline = null;
  if (R > 0) {
    const img = new ImageData(W, H), o = img.data;
    for (let p = 0, i = 0; p < N; p++, i += 4) {
      // Half-pixel blend along the outer edge, so it isn't jagged.
      const a = outside[p] ? clamp01(R + 0.5 - dist[p]) : 1;
      if (a > 0) { o[i] = col[0]; o[i + 1] = col[1]; o[i + 2] = col[2]; o[i + 3] = a * 255; }
    }
    outline = toCanvas(img);
  } else {
    outline = document.createElement('canvas');
    outline.width = W; outline.height = H;
  }

  let cut = null;
  if (lw) {
    // A thin line just inside the sticker's outer edge.
    const toOutside = distanceTransform(outside, W, H);
    const img = new ImageData(W, H), o = img.data;
    for (let p = 0, i = 0; p < N; p++, i += 4) {
      if (outside[p]) continue;
      const a = clamp01(lw + 0.5 - toOutside[p]);
      if (a > 0) { o[i] = 255; o[i + 1] = 0; o[i + 2] = 255; o[i + 3] = a * 255; }
    }
    cut = toCanvas(img);
  }
  return { pad, outline, cut };
}

// Exact Euclidean distance from every pixel to the nearest pixel where
// feature[p] is 1. Felzenszwalb & Huttenlocher's method: one pass down the
// columns, one along the rows, each in linear time.
function distanceTransform(feature, w, h) {
  const INF = 1e20, n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const out = new Float32Array(w * h);
  const pass = (len) => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = feature[y * w + x] ? 0 : INF;
    pass(h);
    for (let y = 0; y < h; y++) out[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = out[y * w + x];
    pass(w);
    for (let x = 0; x < w; x++) out[y * w + x] = Math.sqrt(d[x]);
  }
  return out;
}

function toCanvas(imageData) {
  const c = document.createElement('canvas');
  c.width = imageData.width; c.height = imageData.height;
  c.getContext('2d').putImageData(imageData, 0, 0);
  return c;
}
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// Outline controls: redraw every result, a moment after the last change
// (big images take a fraction of a second to trace).
let olTimer;
function outlineChanged() {
  els.olControls.hidden = !els.olOn.checked;
  els.olThickOut.textContent = `${els.olThick.value}%`;
  clearTimeout(olTimer);
  olTimer = setTimeout(() => items.forEach(render), 120);
}
for (const input of [els.olOn, els.olThick, els.olCut]) input.addEventListener('input', outlineChanged);
document.querySelectorAll('.sw').forEach((btn) => btn.addEventListener('click', () => {
  olColour = btn.dataset.col;
  document.querySelectorAll('.sw').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  els.olCustom.classList.remove('on');
  outlineChanged();
}));
els.olCustom.addEventListener('input', () => {
  olColour = els.olCustom.value;
  document.querySelectorAll('.sw').forEach((b) => b.setAttribute('aria-pressed', 'false'));
  els.olCustom.classList.add('on');
  outlineChanged();
});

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
      x: (e.clientX - rect.left - offX) / scale - item.view.pad + item.view.x,
      y: (e.clientY - rect.top - offY) / scale - item.view.pad + item.view.y,
      scale, rect,
    };
  };

  const moveRing = (e) => {
    if (!item.view) return;
    const { scale, rect } = toImage(e);
    const size = +$('brushSize').value;
    const parent = ring.parentElement.getBoundingClientRect();
    Object.assign(ring.style, {
      width: `${size}px`, height: `${size}px`,
      left: `${e.clientX - parent.left}px`, top: `${e.clientY - parent.top}px`,
    });
    return { scale, rect };
  };

  // ----- zoom + pan (pinch on phones, Ctrl+scroll / trackpad pinch on laptops)
  //
  // The canvas is scaled with a CSS transform inside its box. toImage()
  // reads the transformed position, so brushing stays accurate at any zoom.
  const zoom = { s: 1, tx: 0, ty: 0 };
  const fitBtn = item.el.querySelector('.fit');
  const MAX_ZOOM = 12;
  function applyZoom() {
    const w = canvas.offsetWidth, h = canvas.offsetHeight;
    zoom.s = Math.min(MAX_ZOOM, Math.max(1, zoom.s));
    // Keep the picture covering its box: no panning off into empty space.
    zoom.tx = Math.min(0, Math.max(w - w * zoom.s, zoom.tx));
    zoom.ty = Math.min(0, Math.max(h - h * zoom.s, zoom.ty));
    canvas.style.transform = zoom.s === 1 ? '' : `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.s})`;
    fitBtn.hidden = zoom.s === 1;
  }
  item.applyZoom = applyZoom;
  item.resetZoom = () => { zoom.s = 1; zoom.tx = 0; zoom.ty = 0; applyZoom(); };
  fitBtn.addEventListener('click', item.resetZoom);

  // Zoom to scale s, keeping the screen point (cx, cy) over the same spot
  // of the picture (local = that spot in unzoomed canvas pixels).
  function zoomAround(s, cx, cy, local) {
    const r = canvas.getBoundingClientRect();
    const originX = r.left - zoom.tx, originY = r.top - zoom.ty;   // untransformed corner
    zoom.s = Math.min(MAX_ZOOM, Math.max(1, s));
    zoom.tx = cx - originX - local.x * zoom.s;
    zoom.ty = cy - originY - local.y * zoom.s;
    applyZoom();
  }
  const localPoint = (cx, cy) => {
    const r = canvas.getBoundingClientRect();
    return { x: (cx - r.left) / zoom.s, y: (cy - r.top) / zoom.s };
  };

  canvas.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !item.result || item.cropping) return;   // plain scrolling still scrolls the page
    e.preventDefault();
    // Trackpad pinches send small steps; a mouse wheel notch is ~100, so
    // cap it (at most ~1.6x per notch).
    const step = Math.max(-50, Math.min(50, e.deltaY));
    zoomAround(zoom.s * Math.exp(-step * 0.01), e.clientX, e.clientY, localPoint(e.clientX, e.clientY));
  }, { passive: false });

  const pointers = new Map();   // finger/mouse id -> latest position
  let gesture = null;           // { kind: 'pinch' | 'pan' | 'scroll', ... }

  const startPinch = () => {
    const [a, b] = [...pointers.values()];
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    gesture = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: zoom.s, local: localPoint(mx, my) };
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!item.result || item.cropping) return;   // (the crop box handles it)
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 2) {
      // Second finger: it's a pinch, not a brush stroke. Cancel the dab
      // the first finger already made.
      if (stroke) { revertStroke(); stroke = null; }
      startPinch();
      return;
    }
    if (pointers.size > 2 || gesture) return;

    if (tool === 'off' || busy) {
      if (zoom.s > 1) gesture = { kind: 'pan', x: e.clientX, y: e.clientY, tx: zoom.tx, ty: zoom.ty };
      // The canvas takes all touches (so pinches reach us), so scroll the
      // page by hand when you're just swiping past it.
      else if (e.pointerType === 'touch') gesture = { kind: 'scroll', y: e.clientY };
      return;
    }
    beginStroke(e);
  });

  function beginStroke(e) {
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
  }

  canvas.addEventListener('pointermove', (e) => {
    moveRing(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (gesture?.kind === 'pinch') {
      if (pointers.size < 2) return;
      const [a, b] = [...pointers.values()];
      const s = gesture.s * Math.hypot(a.x - b.x, a.y - b.y) / gesture.dist;
      zoomAround(s, (a.x + b.x) / 2, (a.y + b.y) / 2, gesture.local);
      return;
    }
    if (gesture?.kind === 'pan') {
      zoom.tx = gesture.tx + e.clientX - gesture.x;
      zoom.ty = gesture.ty + e.clientY - gesture.y;
      applyZoom();
      return;
    }
    if (gesture?.kind === 'scroll') {
      window.scrollBy(0, gesture.y - e.clientY);
      gesture.y = e.clientY;
      return;
    }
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
    // The subject's shape may have changed: re-crop / re-trace the outline.
    if (els.crop.checked || els.olOn.checked) render(item);
    updateButtons();
  };
  const release = (e) => {
    pointers.delete(e.pointerId);
    if (gesture) {
      // A pinch ends when the fingers come off; a finger left behind
      // doesn't start painting.
      if (!pointers.size) gesture = null;
      return;
    }
    end(e);
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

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
    paintView(item, x0, y0, x1, y1);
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
    paintView(item, x0, y0, x1, y1);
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
  if (item.cropping) return;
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

// e.g. "photo_nobg_DemonBunny-BGRemover.png": the picture's own name first
// (so files still sort together), then a reminder of where it was made.
function outName(name) {
  const kind = els.olOn.checked ? 'sticker' : 'nobg';
  return `${name.replace(/\.[^.]+$/, '')}_${kind}_DemonBunny-BGRemover.png`;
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
