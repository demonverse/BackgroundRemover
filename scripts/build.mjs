// Builds the self-contained site:
//   vendor/bgremoval.js  - the background-removal library, bundled
//   data/                - the AI model + ONNX runtime files it loads
// Everything is served from this site, so visitors' browsers never
// contact a third-party server.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dataSrc = path.join(root, 'node_modules/@imgly/background-removal-data/dist');
const dataOut = path.join(root, 'data');

// Only the files this site uses. Threaded wasm is skipped: it needs
// cross-origin isolation headers, which GitHub Pages can't send.
const KEEP = [
  '/models/medium',
  '/onnxruntime-web/ort-wasm-simd.wasm',
  '/onnxruntime-web/ort-wasm.wasm',
];

const all = JSON.parse(fs.readFileSync(path.join(dataSrc, 'resources.json'), 'utf8'));
const kept = {};
fs.rmSync(dataOut, { recursive: true, force: true });
fs.mkdirSync(dataOut);
for (const key of KEEP) {
  if (!all[key]) throw new Error(`missing resource ${key}`);
  kept[key] = all[key];
  for (const chunk of all[key].chunks) {
    fs.copyFileSync(path.join(dataSrc, chunk.hash), path.join(dataOut, chunk.hash));
  }
}
fs.writeFileSync(path.join(dataOut, 'resources.json'), JSON.stringify(kept, null, 1));

await build({
  entryPoints: [path.join(root, 'src/entry.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  outfile: path.join(root, 'vendor/bgremoval.js'),
  legalComments: 'linked',
});
console.log('built vendor/bgremoval.js and data/ (%d files)', fs.readdirSync(dataOut).length);
