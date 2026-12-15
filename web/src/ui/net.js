// Клиент онлайна: WebSocket с автопереподключением и очередью обработчиков.
import { deviceToken, profile, settings } from './store.js';
import { initData, userName } from './tg.js';

// Сервер — тот же адрес, если игра открыта с него; иначе — основной адрес игры.
export const MAIN_SERVER = 'https://chess.dvdfile.site';
let base = null, probing = null;
const LIVE_ONLY = new Set(['act', 'mull', 'resign', 'drawOffer', 'drawAnswer', 'rematch', 'rematchCancel', 'resume']);

export async function serverBase() {
  if (base) return base;
  if (probing) return probing;
  probing = (async () => {
    for (const cand of [location.origin, MAIN_SERVER]) {
      try {
        const r = await fetch(cand + '/api/health', { cache: 'no-store' });
        if (r.ok && (await r.json()).ok) return (base = cand);
      } catch { /* следующий вариант */ }
    }
    return '';
  })().finally(() => { probing = null; });
  return probing;
}

export class Net {
  constructor() { this.ws = null; this.handlers = {}; this.open = false; this.closing = false; this.retry = 0; this.me = null; this.queue = []; this.hadOpen = false; }
  on(t, fn) { this.handlers[t] = fn; return this; }
  async connect() {
    const b = await serverBase();
    if (!b) throw new Error('Сервер онлайна недоступен');
    if (this.ws && this.ws.readyState <= 1 && this.ready) return this.ready;
    this.closing = false;
    this.ready = new Promise((res, rej) => {
      const ws = new WebSocket(b.replace(/^http/, 'ws') + '/ws');
      this.ws = ws;
      let settled = false;
      const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(fail); fn(v); } };
      const fail = setTimeout(() => {
        try { ws.close(); } catch { /* */ }
        if (this.ws === ws) this.ws = null;
        done(rej, new Error('Нет ответа сервера'));
      }, 8000);
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.open = true; this.retry = 0;
        let ref = null; try { ref = localStorage.getItem('cc_ref'); } catch { /* */ }
        ws.send(JSON.stringify({ t: 'hello', token: deviceToken(), initData: initData(), name: profile.name || userName() || 'Игрок', avatar: profile.avatar,
          ref, look: { skin: settings.skin, title: settings.title || '' } }));
      };
      ws.onmessage = e => {
        if (this.ws !== ws) return;
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === 'welcome') {
          const isReconnect = this.hadOpen;
          this.hadOpen = true;
          this.me = m.me;
          done(res, m);
          if (isReconnect) (this.handlers.reconnect || (() => {}))(m);
          for (const q of this.queue.splice(0)) this.send(q);
        }
        (this.handlers[m.t] || this.handlers['*'] || (() => {}))(m);
      };
      ws.onclose = () => {
        if (this.ws === ws) { this.open = false; this.me = null; this.ws = null; }
        this.queue = this.queue.filter(q => !LIVE_ONLY.has(q.t));
        done(rej, new Error('Соединение закрыто'));
        (this.handlers.disconnect || (() => {}))();
        if (!this.closing && this.retry < 30) {
          const delay = Math.min(5000, 500 * 2 ** this.retry++);
          setTimeout(() => { if (!this.closing && !this.ws) this.connect().catch(() => {}); }, delay);
        }
      };
      ws.onerror = () => {};
    });
    return this.ready;
  }
  send(m) {
    if (this.ws && this.ws.readyState === 1 && this.me) this.ws.send(JSON.stringify(m));
    else if (!LIVE_ONLY.has(m.t)) this.queue.push(m);
  }
  close() { this.closing = true; this.me = null; this.open = false; if (this.ws) this.ws.close(); }
}

export async function api(path, body) {
  const b = await serverBase();
  if (!b) throw new Error('Сервер недоступен');
  const r = await fetch(b + path, body ? { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {});
  return r.json();
}
