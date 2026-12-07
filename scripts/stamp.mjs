// Cache-busting: after an update, browsers must fetch the new scripts
// rather than mix a fresh page with cached old code. Run before committing
// a change to app.js or worker.js:
//   npm run stamp
// It points app.js at worker.js?v=<hash of worker.js>, then index.html at
// app.js?v=<hash of app.js>.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);

function stamp(file, pattern, replacement) {
  const p = path.join(root, file);
  const text = fs.readFileSync(p, 'utf8');
  if (!pattern.test(text)) throw new Error(`no match in ${file}`);
  fs.writeFileSync(p, text.replace(pattern, replacement));
}

const w = hashOf(fs.readFileSync(path.join(root, 'worker.js')));
stamp('app.js', /'worker\.js\?v=[0-9a-f]+'/, `'worker.js?v=${w}'`);
const a = hashOf(fs.readFileSync(path.join(root, 'app.js')));
stamp('index.html', /src="app\.js(\?v=[0-9a-f]+)?"/, `src="app.js?v=${a}"`);
console.log(`app.js -> worker.js?v=${w}; index.html -> app.js?v=${a}`);
