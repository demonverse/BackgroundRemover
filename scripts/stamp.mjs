// Cache-busting: points index.html at app.js?v=<hash of app.js>, so after
// an update browsers fetch the new script instead of mixing a fresh page
// with a cached old one. Run before committing a change to app.js:
//   npm run stamp
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const js = fs.readFileSync(path.join(root, 'app.js'));
const hash = crypto.createHash('sha256').update(js).digest('hex').slice(0, 10);
const file = path.join(root, 'index.html');
const html = fs.readFileSync(file, 'utf8');
const next = html.replace(/src="app\.js(\?v=[0-9a-f]+)?"/, `src="app.js?v=${hash}"`);
if (next === html && !html.includes(`app.js?v=${hash}`)) throw new Error('script tag not found');
fs.writeFileSync(file, next);
console.log(`index.html -> app.js?v=${hash}`);
