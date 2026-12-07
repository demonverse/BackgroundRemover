// Runs the AI cutout in a background thread, so the page stays responsive
// (and can show "still working" messages) while the model does its sums.
// Same library and model files as before, all served from this site.
import { removeBackground } from './vendor/bgremoval.js';

self.onmessage = async ({ data }) => {
  const { id, blob, publicPath } = data;
  try {
    const result = await removeBackground(blob, {
      publicPath,
      model: 'medium',
      proxyToWorker: false,
      output: { format: 'image/png' },
      progress: (key, current, total) => self.postMessage({ id, type: 'progress', key, current, total }),
    });
    self.postMessage({ id, type: 'done', blob: result });
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
