# 228 Zine background remover

A free background remover that runs entirely in your browser. There's no sign-up, no cookies, no analytics, and no uploads.

**Use it:** https://demonverse.github.io/BackgroundRemover/

## Two modes

- **photo · AI cutout**: for people, pets, products, and stickers on walls. Uses the
  [@imgly/background-removal](https://github.com/imgly/background-removal-js) model
  (ISNet, run with ONNX Runtime WebAssembly). The model (~90 MB) is downloaded once
  from this site and cached by the browser.
- **scan · paper remover**: for drawings and line art on paper or a flat colour.
  Pixels close to the background colour turn transparent, with a soft edge and halo
  cleanup. By default it only removes background touching the image border, so white
  areas inside a drawing are kept.

Then, in either mode, the **touch-up brush** lets you erase leftover bits or restore parts
the cutout took by painting on the result. Hold Shift for straight lines; Ctrl+Z undoes. Touch-ups survive re-runs and
slider changes. Pinch (or Ctrl+scroll / trackpad pinch) zooms into the result for fiddly bits;
two fingers pan, and "fit" zooms back out.

**Sticker outline** adds a die-cut border that follows the shape, ready to print: thickness
(as a % of the sticker's size), white, black or any colour, and an optional magenta cut line.
It uses an exact distance transform at full resolution, and fills gaps inside the shape so
the result is one sticker with a single cut line around the outside.

**Remove tiny specks** (on by default) clears stray dots and dust: any blob of touching pixels
smaller than a set % of the biggest blob. The raw cutout is kept, so it can be changed or turned
off, and the restore brush can still paint anything back.

**Crop photo** (button on each picture) lets you drag a box on the original to choose which part
to use, before removal. Handy for one sticker on a crowded wall; the AI also does better with less
to look at. Works with a mouse or a finger. Changing it runs the removal again on the new part.

**Crop result** trims the finished cutout instead. Nothing is re-run and brush touch-ups are kept.
The apply / whole picture / cancel buttons for both appear just under the picture's own buttons.

## Privacy

Everything runs locally in the browser tab. The model files are hosted in this repo
(`data/`), not on a CDN, and the page's Content-Security-Policy blocks connections to
any other server. Saved PNGs contain no EXIF/location data.

## Files

- `index.html`, `app.js`: the page
- `worker.js`: runs the AI cutout in a background thread, so the page stays responsive
- `vendor/bgremoval.js`: the bundled library (built)
- `data/`: model + ONNX runtime wasm, split into chunks (built)
- `scripts/build.mjs`: rebuilds `vendor/` and `data/` from `node_modules`
- `fonts/`: Share Tech Mono (SIL Open Font License, `fonts/OFL.txt`)

Rebuild:

```
npm install
npm run build
```

After changing `app.js` or `worker.js`, run `npm run stamp` before committing. It updates the
`?v=` version tags so browsers load the new code instead of a cached old copy.

The library is pinned to 1.4.5 because that's the newest model-data package on npm.

## Licence

AGPL-3.0 (see `LICENSE.md`), the same licence as @imgly/background-removal, which this
page bundles. Share Tech Mono is under the SIL OFL.
