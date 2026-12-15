// Регрессионные тесты по итогам аудита безопасности и надёжности.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/index.js';
import { checkInitData, signInitData } from '../server/auth.mjs';
import { openDb } from '../server/db.mjs';
import { openShop, productInfo } from '../server/shop.mjs';
import { openTournaments } from '../server/tournament.mjs';
import { redactState, redactEvents, redactSpectator } from '../server/redact.mjs';
import { createGame, start, apply, sameAction, settle } from '../web/src/engine/game.js';
import { sqIdx } from '../web/src/engine/rules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('auth: многобайтовый UTF-8 в hash не роняет checkInitData', () => {
  const tok = '123:TEST';
  const badHash = 'а'.repeat(64); // 64 UTF-16 символа, но 128 байт UTF-8
  const qs = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: '{"id":1}', hash: badHash }).toString();
  assert.equal(checkInitData(qs, tok), null);
});

test('db: смена Telegram-аккаунта на общем устройстве не подменяет чужой профиль и не падает по UNIQUE', () => {
  const D = openDb(':memory:');
  const tokA = crypto.randomBytes(16).toString('hex');
  const A = D.player({ token: tokA, tg: { id: 101, name: 'Алиса' }, avatar: 2 });
  // Новый пользователь B заходит с тем же localStorage token устройства A
  const B = D.player({ token: tokA, tg: { id: 102, name: 'Боб' }, avatar: 5 });
  assert.notEqual(A.id, B.id, 'Боб не должен попасть в аккаунт Алисы');
  assert.equal(D.getPlayer(A.id).name, 'Алиса', 'имя Алисы не перезаписано');
  assert.equal(D.getPlayer(A.id).tg_id, 101);
  assert.equal(D.getPlayer(B.id).tg_id, 102);

  // Пользователь C создан без token_hash (например, через магазин/турнир), а потом заходит с гостевого устройства
  const tokGuest = crypto.randomBytes(16).toString('hex');
  const G = D.player({ token: tokGuest, name: 'Гость' });
  const C = D.player({ tg: { id: 103, name: 'Чарли' } });
  const C2 = D.player({ token: tokGuest, tg: { id: 103, name: 'Чарли' } });
  assert.equal(C2.id, C.id);
  assert.notEqual(C2.id, G.id);
});

test('shop: productInfo не отдаёт свойства Object.prototype', () => {
  assert.equal(productInfo('toString'), null);
  assert.equal(productInfo('constructor'), null);
  assert.equal(productInfo('__proto__'), null);
  assert.ok(productInfo('skin_amethyst'));
});

test('redact: туман войны скрывает чужие фигуры для игрока, но не для зрителя; событие charge скрыто от соперника', () => {
  let st = createGame({ seed: 7, chaos: true, fog: true });
  st = start(st).state;
  st.chaos.fog = st.ply + 4;
  const wView = redactState(st, 'w');
  // Чёрные фигуры на 7-8 горизонталях далеко от белых — должны быть скрыты
  assert.equal(wView.board[sqIdx('e8')], null, 'чёрный король в тумане скрыт от белых');
  assert.ok(wView.board[sqIdx('e1')], 'свой король виден');
  const specView = redactSpectator(st);
  assert.ok(specView.board[sqIdx('e8')], 'зритель видит всю доску');

  const evs = redactEvents([{ t: 'charge', side: 'b' }, { t: 'charge', side: 'w' }], 'w');
  assert.equal(evs.length, 1);
  assert.equal(evs[0].side, 'w');
});

test('engine: sameAction различает uid при сбросе, не падает на плохом tg, а сброс обнуляет заряд', () => {
  assert.equal(sameAction({ k: 'c', id: 'shield', tg: [12] }, { k: 'c', id: 'shield', tg: 12 }), false);
  assert.equal(sameAction({ k: 'd', id: 'storm', uid: 1 }, { k: 'd', id: 'storm', uid: 2 }), false);
  assert.equal(sameAction({ k: 'd', id: 'storm', uid: 1 }, { k: 'd', id: 'storm', uid: 1 }), true);

  let st = createGame({ seed: 1, fen: '4k3/8/8/8/8/8/8/4K3', hand: { w: [], b: [] }, mana: { w: 5, b: 0 } });
  st = start(st).state;
  st.hand.w = [{ uid: 50, id: 'storm', ch: 3 }, { uid: 51, id: 'storm', ch: 0 }];
  st.pending = { k: 'discard', side: 'w' };
  const after = apply(st, { k: 'd', uid: 50, id: 'storm' }).state;
  assert.equal(after.hand.w.length, 1);
  assert.equal(after.hand.w[0].uid, 51);
  assert.equal(after.discard.w[0].ch, undefined, 'сброшенная карта теряет заряд');
});

test('engine: замороженная фигура не сгорает на лаве', () => {
  let st = createGame({ seed: 2, fen: '4k3/8/8/3N4/8/8/P7/4K3', chaos: true, mana: { w: 0, b: 0 } });
  st = start(st).state;
  st.chaos.lava = st.ply + 4;
  const knight = st.board[sqIdx('d5')];
  st.frozen[knight.id] = st.ply + 4;
  const res = apply(st, { k: 'm', from: sqIdx('a2'), to: sqIdx('a3') }).state;
  assert.ok(res.board[sqIdx('d5')], 'замороженный конь на d5 пережил лаву');
});

test('engine: эффект-мат учитывает бесполезный «Дар хаоса» защитника', () => {
  let st = createGame({ seed: 3, fen: '7k/p4K1b/7Q/8/8/8/8/8', chaos: true, decks: { w: [], b: [] }, mana: { w: 9, b: 0 } });
  st = start(st).state;
  st.hand = { w: [{ uid: 1, id: 'meteor' }], b: [] };
  // Задаём чёрным дар из карт, которые не спасают от мата
  st.chaos.gift = { w: null, b: ['ritual', 'insight', 'mark'] };
  st = apply(st, { k: 'c', id: 'meteor', uid: 1, tg: [sqIdx('g8')] }).state;
  const impact = apply(st, { k: 'm', from: sqIdx('a7'), to: sqIdx('a6') }).state;
  assert.deepEqual(impact.result, { winner: 'w', reason: 'mate' });
});

test('tournament: одновременное завершение двух полуфиналов не теряет победителя (нет async-гонки)', async () => {
  const D = openDb(':memory:');
  let seq = 1, codeN = 0;
  const posts = [];
  const T = openTournaments(D.db, {
    post: async (chat, html, kb) => { await new Promise(r => setTimeout(r, 25)); posts.push({ chat, html, kb }); return seq++; },
    edit: async () => {},
    code: () => `T000${++codeN}`,
    link: c => `https://t.me/b?start=room_${c}`,
    award: () => {},
  });
  const { t } = await T.create(-100, 4, { id: 1, first_name: 'A' });
  for (const [id, fn] of [[1, 'A'], [2, 'B'], [3, 'C'], [4, 'D']]) await T.button('tj', t.id, { id, first_name: fn });
  const cur = T.get(t.id);
  const [m1, m2] = cur.rounds[0];
  // Оба полуфинала завершаются параллельно в одном тике до завершения fx.post
  await Promise.all([
    T.result(m1.code, { winner: m1.a, black: m1.b, reason: 'mate' }),
    T.result(m2.code, { winner: m2.b, black: m2.b, reason: 'mate' }),
  ]);
  const after = T.get(t.id);
  assert.equal(after.rounds.length, 2, 'турнир перешёл в финал без потери победителя');
  assert.equal(after.rounds[0][0].winner, m1.a);
  assert.equal(after.rounds[0][1].winner, m2.b);
});

test('server security: /owner одноразовый, my_chat_member только от владельца, saveMeta не подделывает косметику, бан кикает онлайн, статика и 400', async () => {
  const PORT = 39100 + Math.floor(Math.random() * 800), TGPORT = PORT + 10000;
  const BOT = '515151:SEC_TEST';
  const URL_ = `http://127.0.0.1:${PORT}`;
  const calls = [], updates = [];
  let uid = 1;
  const tgsrv = http.createServer((req, res) => {
    let d = ''; req.on('data', x => { d += x; });
    req.on('end', () => {
      const method = req.url.split('/').pop(), body = d ? JSON.parse(d) : {};
      const ok = result => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result })); };
      if (method === 'getUpdates') {
        const send = () => ok(updates.splice(0).map(u => ({ update_id: uid++, ...u })));
        return updates.length ? send() : setTimeout(send, 100);
      }
      calls.push([method, body]);
      if (method === 'getMe') return ok({ id: 51, username: 'cc_sec_bot', has_main_web_app: false });
      return ok(true);
    });
  });
  await new Promise(r => tgsrv.listen(TGPORT, '127.0.0.1', r));
  const srv = spawn(process.execPath, ['--no-warnings', 'server/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(os.tmpdir(), `cc_sec_${PORT}.db`), BOT_TOKEN: BOT, TG_API_BASE: `http://127.0.0.1:${TGPORT}`, PUBLIC_URL: URL_, ADMIN_TOKEN: 'adm_sec_token' },
  });
  await new Promise((res, rej) => { srv.stdout.on('data', d => { if (String(d).includes('сервер')) res(); }); srv.on('exit', rej); });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, msg, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(40); } throw new Error(msg); };
  const initData = (id, name) => signInitData({ user: JSON.stringify({ id, first_name: name }), auth_date: String(Math.floor(Date.now() / 1000)) }, BOT);
  const wsClient = (tgId, name, extra = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const c = { ws, inbox: [], waiters: [], closed: false };
    c.send = m => ws.send(JSON.stringify(m));
    c.wait = (t, ms = 5000) => {
      const i = c.inbox.findIndex(m => m.t === t);
      if (i >= 0) return Promise.resolve(c.inbox.splice(i, 1)[0]);
      return new Promise((res, rej) => { c.waiters.push({ t, res }); setTimeout(() => rej(new Error(`${name}: нет ${t}`)), ms); });
    };
    ws.on('close', () => { c.closed = true; });
    ws.on('message', raw => {
      const m = JSON.parse(String(raw)), w = c.waiters.find(x => x.t === m.t);
      if (w) { c.waiters.splice(c.waiters.indexOf(w), 1); w.res(m); } else c.inbox.push(m);
    });
    ws.on('open', () => c.send({ t: 'hello', token: crypto.randomBytes(16).toString('hex'), initData: initData(tgId, name), name, ...extra }));
    return c;
  };

  try {
    await until(() => calls.some(c => c[0] === 'getMe'), 'бот не стартовал');

    // 1. Многобайтовый UTF-8 (Latin-1 'é' = 2 байта UTF-8) в x-admin-token → 403, а не 500
    const badAdm = await fetch(URL_ + '/api/admin/stats', { headers: { 'x-admin-token': '\u00e9'.repeat('adm_sec_token'.length) } });
    assert.equal(badAdm.status, 403);

    // 2. Статика: .jpg отдаёт image/jpeg, admin.html с X-Frame-Options: DENY, битый URL → 400
    const jpg = await fetch(URL_ + '/assets/ui/logo_full.jpg');
    assert.equal(jpg.status, 200);
    assert.equal(jpg.headers.get('content-type'), 'image/jpeg');
    const admHtml = await fetch(URL_ + '/admin.html');
    assert.equal(admHtml.headers.get('x-frame-options'), 'DENY');
    const badUri = await fetch(URL_ + '/%E0%A4%A');
    assert.equal(badUri.status, 400);

    // 3. /owner работает ровно один раз, а my_chat_member от чужака не угоняет канал
    const st = await (await fetch(URL_ + '/api/admin/stats', { headers: { 'x-admin-token': 'adm_sec_token' } })).json();
    assert.equal(st.bot.ownerCode.length, 32, '16-байтный hex owner_code');
    updates.push({ message: { chat: { id: 1001, type: 'private' }, from: { id: 1001 }, text: `/owner ${st.bot.ownerCode}` } });
    await until(() => calls.find(c => c[0] === 'sendMessage' && c[1].chat_id === 1001 && /владелец/.test(c[1].text)), 'владелец не назначен');
    updates.push({ message: { chat: { id: 1002, type: 'private' }, from: { id: 1002 }, text: `/owner ${st.bot.ownerCode}` } });
    await until(() => calls.find(c => c[0] === 'sendMessage' && c[1].chat_id === 1002 && /не подошёл/.test(c[1].text)), 'повторный /owner не отклонён');
    updates.push({ my_chat_member: { chat: { id: -999, type: 'channel', title: 'Чужой' }, from: { id: 1002 }, new_chat_member: { status: 'administrator' } } });
    await sleep(250);
    const st2 = await (await fetch(URL_ + '/api/admin/stats', { headers: { 'x-admin-token': 'adm_sec_token' } })).json();
    assert.equal(st2.bot.channel, null, 'чужой пользователь не подключил канал');

    // 4. Спуфинг косметики через saveMeta + невалидный тип skins не ломает hello
    const spoofer = wsClient(2001, 'Хитрый');
    const wS = await spoofer.wait('welcome');
    spoofer.send({ t: 'saveMeta', meta: { xp: 100, skins: ['amethyst', 'polar', 'herald'], titles: ['Чемпион турнира', 'Хакер'] } });
    await sleep(100);
    spoofer.ws.close();
    const spoofer2 = wsClient(2001, 'Хитрый', { look: { skin: 'amethyst', title: 'Чемпион турнира' } });
    const wS2 = await spoofer2.wait('welcome');
    assert.equal(wS2.me.skin, undefined, 'платный скин нельзя подделать через saveMeta');
    assert.equal(wS2.me.title, undefined, 'турнирный титул нельзя подделать через saveMeta');
    spoofer2.send({ t: 'saveMeta', meta: { skins: 123, titles: 'bad' } });
    await sleep(100);
    spoofer2.ws.close();
    const spoofer3 = wsClient(2001, 'Хитрый', { look: { skin: 'classic' } });
    const wS3 = await spoofer3.wait('welcome');
    assert.equal(wS3.me.skin, 'classic', 'некорректный meta.skins не ломает hello');

    // 5. Уход хоста комнаты удаляет комнату; бан немедленно разрывает активный WS
    const host = wsClient(2002, 'Хост');
    await host.wait('welcome');
    host.send({ t: 'create', chaos: false, clock: '7+5' });
    const room = await host.wait('room');
    host.ws.close();
    await sleep(150);
    spoofer3.send({ t: 'join', code: room.code });
    assert.match((await spoofer3.wait('error')).msg, /не найдена/);

    await fetch(URL_ + '/api/admin/ban', { method: 'POST', headers: { 'x-admin-token': 'adm_sec_token', 'content-type': 'application/json' }, body: JSON.stringify({ id: wS.pid, banned: true }) });
    await until(() => spoofer3.closed, 'бан не закрыл активный WS');
  } finally {
    srv.kill();
    tgsrv.close();
  }
});
