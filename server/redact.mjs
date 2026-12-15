// Что видит каждая сторона: без чужой руки, порядка колод, чужих капканов, чужого дара хаоса, скрытых туманом фигур и зерна генератора.
import { fogHidden } from '../web/src/engine/rules.js';

const HIDDEN = { uid: 0, id: '?' };
const hide = arr => arr.map(() => HIDDEN);

export function redactState(st, side) {
  const o = side === 'w' ? 'b' : 'w';
  const out = {
    ...st,
    rng: 0,
    hand: { [side]: st.hand[side], [o]: hide(st.hand[o]) },
    deck: { w: hide(st.deck.w), b: hide(st.deck.b) },
    traps: st.traps.filter(t => t.owner === side),
  };
  if (st.chaos) out.chaos = { ...st.chaos, gift: { [side]: st.chaos.gift[side], [o]: st.chaos.gift[o] ? [] : null } };
  if (st.pending && st.pending.side !== side) out.pending = { k: st.pending.k, side: st.pending.side };
  const fog = fogHidden(st, side);
  if (fog) {
    const board = st.board.slice(), hiddenIds = new Set();
    for (const sq of fog) {
      if (board[sq] && board[sq].s !== side) {
        hiddenIds.add(board[sq].id);
        board[sq] = null;
      }
    }
    out.board = board;
    if (hiddenIds.size) {
      out.shield = Object.fromEntries(Object.entries(st.shield).filter(([id]) => !hiddenIds.has(Number(id))));
      out.frozen = Object.fromEntries(Object.entries(st.frozen).filter(([id]) => !hiddenIds.has(Number(id))));
      out.shackled = Object.fromEntries(Object.entries(st.shackled || {}).filter(([id]) => !hiddenIds.has(Number(id))));
      out.marks = st.marks.filter(m => !hiddenIds.has(m.id));
    }
  }
  return out;
}

export function redactEvents(events, side) {
  const out = [];
  for (const e of events) {
    if (e.side && e.side !== side) {
      if (e.t === 'draw') { out.push({ ...e, card: HIDDEN }); continue; }
      if (e.t === 'trapSet' || e.t === 'charge') continue;
      if (e.t === 'card' && e.id === 'trap') { out.push({ ...e, tg: [] }); continue; }
    }
    out.push(e);
  }
  return out;
}

export function redactAction(a, side, actor) {
  if (!a || actor === side) return a;
  if (a.k === 'c' && a.id === 'trap') return { ...a, tg: [], uid: 0 };
  if (a.k === 'c' || a.k === 'd') return { ...a, uid: 0 };
  if (a.k === 'g') return { k: 'g', id: '?' };
  return a;
}

// Зритель: обе руки и все капканы скрыты, доска видна полностью.
export function redactSpectator(st) {
  const out = {
    ...st,
    rng: 0,
    hand: { w: hide(st.hand.w), b: hide(st.hand.b) },
    deck: { w: hide(st.deck.w), b: hide(st.deck.b) },
    traps: [],
  };
  if (st.chaos) out.chaos = { ...st.chaos, gift: { w: st.chaos.gift.w ? [] : null, b: st.chaos.gift.b ? [] : null } };
  if (st.pending) out.pending = { k: st.pending.k, side: st.pending.side };
  return out;
}
