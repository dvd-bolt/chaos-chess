import { chooseAction } from './bot.js';
self.onmessage = e => {
  const { state, level, id } = e.data;
  const t0 = performance.now();
  try {
    const action = chooseAction(state, level);
    self.postMessage({ id, action, ms: performance.now() - t0 });
  } catch (err) {
    self.postMessage({ id, action: null, error: String(err?.message || err), ms: performance.now() - t0 });
  }
};
