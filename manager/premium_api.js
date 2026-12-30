// manager/premium_api.js — Auto Premium (the game's VIP): buy Aetheria Token with zeny on the in-game Token market,
// unlock Premium, then keep saving Token little by little so the next round is paid before Premium runs out.
//
//   GET  /api/premium                         → settings + market + one row per client (status, Token, Premium end)
//   POST /api/premium/settings                { reserveZeny?, planId?, leadDays? }
//   POST /api/premium/toggle                  { profileId, enabled }   (profileId '*' = every client)
//   POST /api/premium/refresh                 → run one round now
//
// Per enabled client, every ~60 s:
//   1. Plan Script gate: every trigger of the loaded plan must be passed (levels, gear, zeny…). No plan = open.
//      Once passed it stays open for that plan (buying Token lowers zeny and must not re-close a zeny trigger).
//   2. reads the Token market ({type:'open'} — the same request the game's market window sends every 15 s)
//   3. no Premium   → buy Token at the lowest asks (keeps `reserveZeny`) until the plan price, then activate
//      Premium on → spread the next round over (plan days − leadDays): e.g. 7 d plan, 1 d lead → 1000 Token in 6 d
//                    and extend (from the old end date) when Premium is about to end
// Commands go through evalProfilePort (POST). Nothing runs while the Manager is updating / consolidating zeny or
// the bot is shopping / selling / moving zeny on that screen.

const fs = require('fs');
const path = require('path');

const HOUR = 3600000;
const DAY = 86400000;
const DEFAULTS = {
  reserveZeny: 2000000,
  planId: '7d',
  leadDays: 1,
  prebuyNextRound: true,
  requireGearComplete: true,
  consolidateBeforeExpire: false,
  consolidateUnderHours: 10,
  consolidateKeepZeny: 100000
};
const TIMING = {
  tickMs: 60000,
  buyCooldownMs: 90000,
  activateCooldownMs: 5 * 60000,
  renewBeforeMs: 30 * 60000,
  minBatch: 10,
  readTimeoutMs: 9000,
  actTimeoutMs: 15000,
  partialConsolidateCooldownMs: 30 * 60000,
  failConsolidateCooldownMs: 3 * 60000
};
const BUSY_FLAGS = ['__isConsolidating', '__isShopping', '__isAutoSellingNow', '__isManualSelling', '__isStoring',
  '__isMarketScanning', '__isChangingJob', '__isGearRefining', '__isWeightScrollBusy', '__isCardBookBusy', '__isStoneBookBusy', '__isTicketBuying'];

// ---------------------------------------------------------------- in-page snippets
// Hook the game's `exchange` reply once per room, ask for a fresh snapshot and wait for it.
const EXCHANGE_FETCH = `
  if (!room.__pmExHook) { room.__pmExHook = true; room.onMessage('exchange', d => { window.__pmExchange = d; window.__pmExchangeAt = Date.now(); }); }
  const fetchEx = async () => {
    const t0 = Date.now();
    room.send('exchange', { type: 'open' });
    for (let i = 0; i < 40 && !(window.__pmExchangeAt >= t0); i++) await new Promise(r => setTimeout(r, 150));
    return window.__pmExchangeAt >= t0 ? window.__pmExchange : null;
  };`;

const READ_JS = `(async () => {
  const room = typeof window.getGameRoom === 'function' ? window.getGameRoom() : null;
  if (!room || !room.state) return { ok: false, reason: 'not-in-game' };
  let me = null; try { me = room.state.players.get(room.sessionId); } catch (e) {}
  try { if (typeof window.__pmForceSyncCharZeny === 'function') window.__pmForceSyncCharZeny(); } catch (e) {}
  try { if (typeof window.getLiveCharacterData === 'function') window.getLiveCharacterData(true); } catch (e) {}
  let live = null; try { live = typeof window.__getClientLiveState === 'function' ? window.__getClientLiveState() : null; } catch (e) {}
  ${EXCHANGE_FETCH}
  let ex = await fetchEx();
  let claimedZeny = 0;
  if (ex && Number(ex.claimZeny) > 0) {
    claimedZeny = Number(ex.claimZeny) || 0;
    try {
      room.send('exchange', { type: 'claim' });
      await new Promise(r => setTimeout(r, 800));
      const ex2 = await fetchEx();
      if (ex2) ex = ex2;
      if (typeof window.__pmForceSyncCharZeny === 'function') window.__pmForceSyncCharZeny();
    } catch (e) {}
  }
  const zeny = Number((live && live.zeny) != null ? live.zeny : (me && me.zeny)) + claimedZeny || 0;
  const base = (me && me.level) || (live && live.baseLv) || 0;
  const job = (me && me.jobLevel) || (live && live.jobLv) || 0;
  const cls = String((me && me.classId) || (live && live.classId) || '').toLowerCase();
  const name = (me && me.name) || (live && live.charName) || null;
  // Plan Script: every trigger AND Set Gear (gearPlan.steps) must be passed
  const plan = (() => {
    const p = window.__currentScriptPlan;
    if (!window.__planScriptEnabled || !p) return null;
    const nm = (typeof window.getCharacterName === 'function' ? window.getCharacterName() : '') || name || '';
    let st = null; try { st = JSON.parse(localStorage.getItem('pelican_plan_state_' + nm + '_' + (p.id || p.name || 'plan')) || 'null'); } catch (e) {}
    const done = (st && st.done) || {}, pend = (st && st.pending) || {};
    const order = ['novice', p.class1Target, p.class2Target].filter(Boolean).map(x => String(x).toLowerCase());
    const ci = order.indexOf(cls);
    const label = t => t.type === 'base_level' ? 'Base ' + t.targetLevel : t.type === 'job_level' ? 'Job ' + t.targetLevel + (t.classId ? ' ' + t.classId : '')
      : t.type === 'zeny' ? 'เงิน ' + Number(t.targetZeny || 0).toLocaleString() + ' z' : String(t.type);
    const blocked = [];
    const trigs = p.triggers || [];
    const trigId = (t, i) => t.id || ((t.type || 'base_level') + '_' + t.targetLevel + '_' + i);
    const gearSteps = (p.gearPlan && Array.isArray(p.gearPlan.steps)) ? p.gearPlan.steps : [];
    const gearStartIdx = gearSteps.length
      ? order.indexOf(String(p.gearPlan.startClass || 'novice').toLowerCase())
      : -1;
    const gearActive = gearStartIdx >= 0 && ci >= gearStartIdx;
    let stateDirty = false;
    for (let i = 0; i < trigs.length; i++) {
      const t = trigs[i];
      if (!t) continue;
      const tid = trigId(t, i);
      if (done[tid]) continue;
      if (pend[tid]) {
        const pe = pend[tid];
        const left = Array.isArray(pe.actions) ? pe.actions.map(ai => (t.actions || [])[ai]).filter(Boolean) : (t.actions || []);
        const onlyEquipLeft = left.length > 0 && left.every(a => a && a.type === 'equip_item');
        const timedOut = pe.firstAt && (Date.now() - pe.firstAt > 30 * 60 * 1000);
        const laterDone = trigs.some((t2, j) => {
          if (!t2 || j === i || !done[trigId(t2, j)]) return false;
          if (t.type === 'base_level' && t2.type === 'base_level') return (Number(t2.targetLevel) || 0) > (Number(t.targetLevel) || 0);
          return false;
        });
        if (onlyEquipLeft && (timedOut || gearActive || laterDone || base >= 99)) {
          delete pend[tid];
          done[tid] = Date.now();
          stateDirty = true;
          continue;
        }
        blocked.push(label(t) + ' (ยังทำไม่เสร็จ)');
        continue;
      }
      let ok = true;
      if (t.type === 'base_level') ok = base >= (Number(t.targetLevel) || 0);
      else if (t.type === 'job_level') {
        const ti = t.classId ? order.indexOf(String(t.classId).toLowerCase()) : -1;
        if (t.classId && (ti < 0 || ci < 0)) ok = true; // unknown class order → don't block
        else if (t.classId && ci !== ti) ok = ci > ti;
        else ok = job >= (Number(t.targetLevel) || 0);
      } else if (t.type === 'zeny') ok = zeny >= (Number(t.targetZeny) || 0);
      if (!ok) blocked.push(label(t));
    }
    let gearBlocked = false;
    if (gearSteps.length > 0) {
      if (gearStartIdx >= 0 && ci >= 0 && ci < gearStartIdx) {
        blocked.push('เซ็ตอุปกรณ์ (รออาชีพ ' + (p.gearPlan.startClass || '') + ')');
        gearBlocked = true;
      } else if (typeof window.getGearPlanStatus === 'function') {
        const gs = window.getGearPlanStatus();
        if (gs && gs.step) {
          const stp = gs.step;
          const desc = stp.kind === 'refine'
            ? ('ตีบวก ' + stp.itemName + ' +' + stp.toLevel)
            : stp.kind === 'card'
              ? ('ใส่การ์ด ' + stp.cardName + ' ใน ' + stp.itemName)
              : ('สวม ' + stp.itemName + (stp.options ? ' [' + stp.options + ']' : ''));
          blocked.push('เซ็ตอุปกรณ์ (' + (gs.index + 1) + '/' + gs.total + '): ' + desc);
          gearBlocked = true;
        } else {
          let sk = null;
          try { sk = JSON.parse(localStorage.getItem('pelican_gear_skip_' + nm + '_' + (p.id || p.name || 'plan')) || 'null'); } catch (e) {}
          if (sk) {
            const wi = gearSteps.findIndex(x => x && sk[x.id] && sk[x.id].until && sk[x.id].until > Date.now());
            if (wi >= 0) {
              const wx = gearSteps[wi];
              blocked.push('เซ็ตอุปกรณ์ (' + (wi + 1) + '/' + gearSteps.length + '): ' + (wx.itemName || '') + ' (รอลองใหม่)');
              gearBlocked = true;
            }
          }
        }
      } else {
        blocked.push('เซ็ตอุปกรณ์ (' + gearSteps.length + ' รายการ)');
        gearBlocked = true;
      }
    }
    if (stateDirty && st) {
      try { localStorage.setItem('pelican_plan_state_' + nm + '_' + (p.id || p.name || 'plan'), JSON.stringify(st)); } catch (e) {}
    }
    return { id: String(p.id || p.name || 'plan'), name: p.name || null, blocked, gearBlocked };
  })();
  return {
    ok: true, name, zeny, level: base,
    botRunning: window.__isBotRunning === true,
    busy: ${JSON.stringify(BUSY_FLAGS)}.filter(k => window[k] === true),
    plan,
    exchange: ex ? {
      tokens: Number(ex.tokens) || 0,
      premiumUntil: ex.premiumUntil || null,
      plans: Array.isArray(ex.premiumPlans) ? ex.premiumPlans.map(x => ({ id: x.id, days: x.days, tokens: x.tokens })) : [],
      bestAsk: ex.bestAsk || ((ex.book && Array.isArray(ex.book.asks) && ex.book.asks[0] && ex.book.asks[0].price) || null),
      bestBid: ex.bestBid || ((ex.book && Array.isArray(ex.book.bids) && ex.book.bids[0] && ex.book.bids[0].price) || null),
      feePercent: ex.feePercent,
      claimZeny: Number(ex.claimZeny) || 0,
      claimedZeny,
      asks: ((ex.book && ex.book.asks) || []).slice(0, 40).map(a => ({ price: a.price, qty: a.qty })),
      openOrders: Array.isArray(ex.orders) ? ex.orders.length : 0,
      askOrders: Array.isArray(ex.orders) ? ex.orders.filter(o => o && o.side === 'ask').map(o => ({ orderId: o.orderId, price: o.price, qty: o.qty, remaining: o.remaining != null ? o.remaining : o.qty, createdAt: o.createdAt })) : []
    } : null
  };
})()`;

const ACTIONS = {
  // Buy right now at the lowest asks. Re-checks the wallet first so a stale Manager view can't buy twice.
  buy: (qty, maxZeny, tokensBelow) => `(async () => {
    const room = typeof window.getGameRoom === 'function' ? window.getGameRoom() : null;
    if (!room) return { success: false, error: 'not-in-game' };
    ${EXCHANGE_FETCH}
    const before = await fetchEx();
    if (!before) return { success: false, error: 'อ่านตลาด Token ไม่ได้' };
    if ((Number(before.tokens) || 0) >= ${Number(tokensBelow)}) return { success: false, error: 'Token พอแล้ว', tokens: before.tokens };
    try { if (typeof window.getLiveCharacterData === 'function') window.getLiveCharacterData(true); } catch (e) {}
    room.send('exchange', { type: 'now', side: 'bid', qty: ${Number(qty)}, maxZeny: ${Number(maxZeny)} });
    await new Promise(r => setTimeout(r, 2000));
    try { if (typeof window.getLiveCharacterData === 'function') window.getLiveCharacterData(true); } catch (e) {}
    const after = await fetchEx();
    const b = Number(before.tokens) || 0, a = after ? Number(after.tokens) || 0 : null;
    return { success: a != null && a > b, before: b, after: a, error: a == null ? 'ไม่ได้คำตอบจากตลาด' : (a > b ? null : 'ซื้อไม่ได้ (ไม่มีคนขายในราคานี้ หรือเงินไม่พอ)') };
  })()`,
  // List Token for sale at the lowest ask price (ราคาตั้งขายที่ถูกสุด), NOT at the buyer bid price.
  sell: (qty, price) => `(async () => {
    const room = typeof window.getGameRoom === 'function' ? window.getGameRoom() : null;
    if (!room) return { success: false, error: 'not-in-game' };
    ${EXCHANGE_FETCH}
    const before = await fetchEx();
    if (!before) return { success: false, error: 'อ่านตลาด Token ไม่ได้' };
    const avail = Math.floor(Number(before.tokens) || 0);
    if (avail <= 0) return { success: false, error: 'ไม่มี Token ในตัวละครนี้', tokens: 0, before: 0, after: 0 };
    const reqQty = Math.floor(Number(${Number(qty) || 0}));
    const sellQty = reqQty > 0 ? Math.min(avail, reqQty) : avail;
    if (sellQty <= 0) return { success: false, error: 'จำนวน Token ที่ต้องการขายไม่ถูกต้อง', tokens: avail };
    const asks = (before.book && Array.isArray(before.book.asks))
      ? before.book.asks.filter(a => a && a.price > 0 && a.qty > 0).slice().sort((a, b) => a.price - b.price)
      : [];
    const lowestAsk = (asks[0] && Number(asks[0].price)) || Number(before.bestAsk) || 0;
    const reqPrice = Math.floor(Number(${Number(price) || 0}));
    const sellPrice = reqPrice > 0 ? reqPrice : lowestAsk;
    if (!sellPrice || sellPrice <= 0) return { success: false, error: 'ไม่พบราคาตั้งขายที่ถูกสุดในตลาดตอนนี้', tokens: avail };
    const bAskOrders = Array.isArray(before.orders) ? before.orders.filter(o => o && o.side === 'ask').length : 0;
    const bClaim = Number(before.claimZeny) || 0;
    room.send('exchange', { type: 'order', side: 'ask', price: sellPrice, qty: sellQty });
    await new Promise(r => setTimeout(r, 2000));
    let after = await fetchEx();
    let claimedNow = 0;
    if (after && Number(after.claimZeny) > 0) {
      claimedNow = Number(after.claimZeny) || 0;
      room.send('exchange', { type: 'claim' });
      await new Promise(r => setTimeout(r, 800));
      const afterClaim = await fetchEx();
      if (afterClaim) after = afterClaim;
    }
    try { if (typeof window.getLiveCharacterData === 'function') window.getLiveCharacterData(true); } catch (e) {}
    try { if (typeof window.__pmForceSyncCharZeny === 'function') window.__pmForceSyncCharZeny(); } catch (e) {}
    const aTokens = after ? (Number(after.tokens) || 0) : null;
    const askOrdersList = after && Array.isArray(after.orders)
      ? after.orders.filter(o => o && o.side === 'ask').map(o => ({ orderId: o.orderId, price: o.price, qty: o.qty, remaining: o.remaining != null ? o.remaining : o.qty, createdAt: o.createdAt }))
      : [];
    const aClaim = after ? (Number(after.claimZeny) || 0) : 0;
    const ok = aTokens != null && (aTokens < avail || askOrdersList.length > bAskOrders || aClaim > bClaim || claimedNow > 0);
    const soldQty = (aTokens != null && aTokens < avail) ? (avail - aTokens) : (ok ? sellQty : 0);
    const feePct = Number(before.feePercent) || 2;
    const grossZeny = soldQty * sellPrice;
    const feeZeny = Math.ceil(grossZeny * feePct / 100);
    const netZeny = Math.max(0, grossZeny - feeZeny);
    return {
      success: ok,
      before: avail,
      after: aTokens != null ? aTokens : avail,
      sold: soldQty,
      price: sellPrice,
      lowestAsk,
      bestBid: Number(before.bestBid) || 0,
      feePercent: feePct,
      grossZeny,
      netZeny,
      claimedZeny: claimedNow,
      askOrders: askOrdersList,
      error: ok ? null : (aTokens == null ? 'ไม่ได้คำตอบจากตลาด' : 'ตั้งขาย Token ไม่สำเร็จ')
    };
  })()`,
  activate: (planId, cost) => `(async () => {
    const room = typeof window.getGameRoom === 'function' ? window.getGameRoom() : null;
    if (!room) return { success: false, error: 'not-in-game' };
    ${EXCHANGE_FETCH}
    const before = await fetchEx();
    if (!before) return { success: false, error: 'อ่านตลาด Token ไม่ได้' };
    if ((Number(before.tokens) || 0) < ${Number(cost)}) return { success: false, error: 'Token ไม่พอ' };
    room.send('exchange', { type: 'premium', plan: ${JSON.stringify(String(planId))} });
    await new Promise(r => setTimeout(r, 2000));
    const after = await fetchEx();
    const until = after && after.premiumUntil ? new Date(after.premiumUntil).getTime() : 0;
    const was = before.premiumUntil ? new Date(before.premiumUntil).getTime() : 0;
    return { success: until > was, premiumUntil: after ? after.premiumUntil : null, tokens: after ? after.tokens : null, error: until > was ? null : 'ซื้อ Premium ไม่สำเร็จ' };
  })()`
};

// ---------------------------------------------------------------- pure helpers (unit-tested)
function toMs(v) {
  if (v == null || v === '') return 0;
  const n = typeof v === 'number' ? v : new Date(v).getTime();
  return Number.isFinite(n) ? n : 0;
}

// Walk the sell orders (cheapest first) and see how many Token `budget` zeny buys, up to `want`.
function walkAsks(asks, want, budget) {
  let qty = 0, zeny = 0;
  const sorted = (asks || []).filter(a => a && a.price > 0 && a.qty > 0).sort((a, b) => a.price - b.price);
  for (const a of sorted) {
    if (qty >= want) break;
    const canAfford = Math.floor((budget - zeny) / a.price);
    const take = Math.min(a.qty, want - qty, canAfford);
    if (take <= 0) break;
    qty += take; zeny += take * a.price;
  }
  return { qty, zeny };
}

function estimateTokensZenyCost(ex, needTokens) {
  const want = Math.max(0, Math.ceil(Number(needTokens) || 0));
  if (!ex || want <= 0) return 0;
  const asks = Array.isArray(ex.asks) ? ex.asks : [];
  const w = walkAsks(asks, want, Infinity);
  if (w.qty >= want) return w.zeny;
  const rem = want - w.qty;
  const sorted = asks.filter(a => a && a.price > 0 && a.qty > 0).sort((a, b) => a.price - b.price);
  const tailPrice = (sorted.length ? Number(sorted[sorted.length - 1].price) : 0) || Number(ex.bestAsk) || 0;
  if (tailPrice <= 0) return w.zeny;
  return w.zeny + rem * tailPrice;
}

// How many Token should the wallet hold right now?
// Lump-sum mode ("ซื้อทีเดียวเมื่อเงินถึง"): always target the full package cost (`cost`)
// so the bot waits until Zeny is enough and buys the entire package in a single purchase.
// Returns 0 while Premium is active if `prebuyNextRound === false` (unless inside `consolidateBeforeExpire` window)
// or if more than one full plan period remains.
function tokenTarget(cost, days, leadDays, premiumUntilMs, nowMs, prebuyNextRound, consolidateBeforeExpire, consolidateUnderHours) {
  if (!premiumUntilMs || premiumUntilMs <= nowMs) return cost;
  const remaining = premiumUntilMs - nowMs;
  if (consolidateBeforeExpire && remaining <= Math.max(0, Number(consolidateUnderHours) || 0) * HOUR) {
    return cost;
  }
  if (prebuyNextRound === false) return 0;
  const period = days * DAY;
  if (remaining > period) return 0;
  return cost;
}

function isGearBlockerText(b) {
  return String(b || '').trim().startsWith('เซ็ตอุปกรณ์');
}

function effectivePlan(plan, cfg) {
  if (!plan) return null;
  const reqGear = !cfg || cfg.requireGearComplete !== false;
  if (reqGear) return plan;
  const blocked = Array.isArray(plan.blocked) ? plan.blocked.filter(b => !isGearBlockerText(b)) : [];
  return Object.assign({}, plan, { blocked, gearBlocked: false });
}

// What to do for one client. snap = READ_JS result, cfg = settings, gateOpen = plan gate result (after latch)
function decide(snap, cfg, gateOpen, nowMs, timing) {
  const T = Object.assign({}, TIMING, timing || {});
  if (!snap || !snap.ok) return { action: 'offline', text: 'ออฟไลน์ / ยังไม่เข้าเกม' };
  const ep = effectivePlan(snap.plan, cfg);
  if (!gateOpen) return { action: 'plan', text: 'รอแผน: ' + ((ep && ep.blocked && ep.blocked[0]) || 'ยังไม่ผ่าน') };
  const ex = snap.exchange;
  if (!ex) return { action: 'wait', text: 'อ่านตลาด Token ไม่ได้' };
  const plan = (ex.plans || []).find(p => p.id === cfg.planId) || (ex.plans || [])[0];
  if (!plan) return { action: 'wait', text: 'ไม่พบแพ็กเกจ Premium ในเกม' };
  const until = toMs(ex.premiumUntil);
  const active = until > nowMs;
  const prebuy = !cfg || cfg.prebuyNextRound !== false;
  const consOn = Boolean(cfg && cfg.consolidateBeforeExpire);
  const consUnderHours = consOn ? (Number(cfg.consolidateUnderHours) || DEFAULTS.consolidateUnderHours) : 0;
  const consUnderMs = consOn ? Math.max(0, consUnderHours) * HOUR : 0;
  const inConsolidateWindow = Boolean(consOn && active && (until - nowMs <= consUnderMs));
  const target = tokenTarget(plan.tokens, plan.days, cfg.leadDays, until, nowMs, prebuy, consOn, consUnderHours);
  const base = { plan, target, active, premiumUntil: until || null, tokens: ex.tokens, inConsolidateWindow };
  if (Array.isArray(ex.askOrders) && ex.askOrders.length > 0) {
    const rem = ex.askOrders.reduce((s, o) => s + (Number(o.remaining) || Number(o.qty) || 0), 0);
    return Object.assign(base, { action: 'wait', text: 'กำลังตั้งขาย ' + rem.toLocaleString() + ' Token รอคนซื้อ' });
  }
  const renewWindowMs = inConsolidateWindow ? Math.max(T.renewBeforeMs, consUnderMs) : T.renewBeforeMs;
  if (ex.tokens >= plan.tokens && (!active || until - nowMs <= renewWindowMs)) {
    return Object.assign(base, { action: 'activate', text: active ? 'ต่อ Premium ' + plan.days + ' วัน' : 'ปลดล็อค Premium ' + plan.days + ' วัน' });
  }
  const need = target - ex.tokens;
  if (need <= 0) {
    const idleText = active
      ? (prebuy
        ? 'Premium ใช้งานอยู่ · Token ครบตามแผนแล้ว'
        : (consOn ? `Premium ใช้งานอยู่ (รอรวมเงินเมื่อเหลือ < ${consUnderHours} ชม.)` : 'Premium ใช้งานอยู่ (ปิดซื้อเผื่อรอบถัดไป)'))
      : 'รอปลดล็อค';
    return Object.assign(base, { action: 'idle', text: idleText });
  }
  const budget = Math.max(0, (Number(snap.zeny) || 0) - Math.max(0, Number(cfg.reserveZeny) || 0));
  const neededZeny = estimateTokensZenyCost(ex, need);
  const requiredFullZeny = (inConsolidateWindow && !prebuy && neededZeny > 0) ? Math.ceil(neededZeny * 1.01) : neededZeny;
  const shortfallZeny = Math.max(0, requiredFullZeny - budget);
  const consMeta = inConsolidateWindow && shortfallZeny > 0
    ? { needsConsolidation: true, neededZeny: requiredFullZeny, shortfallZeny }
    : {};
  if (!(ex.asks && ex.asks.length) || neededZeny <= 0) {
    return Object.assign(base, consMeta, { action: 'wait', need, text: 'ยังไม่มีคนขาย Token' });
  }
  if (!prebuy && inConsolidateWindow && shortfallZeny > 0) {
    return Object.assign(base, consMeta, {
      action: 'wait',
      need,
      text: `รอเงินรวมครบก้อนเดียว (< ${consUnderHours} ชม. · ขาดอีก ~${shortfallZeny.toLocaleString()} z)`
    });
  }
  if (budget <= 0) {
    const waitTxt = inConsolidateWindow && shortfallZeny > 0
      ? `รอรวมเงินซื้อ VIP (< ${consUnderHours} ชม. · ขาดอีก ~${shortfallZeny.toLocaleString()} z)`
      : `รอเงินครบซื้อทีเดียว ${need.toLocaleString()} Token (ต้องใช้ ~${neededZeny.toLocaleString()} z · เก็บสำรอง ${Number(cfg.reserveZeny || 0).toLocaleString()} z)`;
    return Object.assign(base, consMeta, { action: 'wait', need, text: waitTxt });
  }
  const w = walkAsks(ex.asks, need, budget);
  if (w.qty < need) {
    const totalMarket = walkAsks(ex.asks, need, Infinity);
    let waitTxt;
    if (inConsolidateWindow && shortfallZeny > 0) {
      waitTxt = `รอรวมเงินซื้อ VIP (< ${consUnderHours} ชม. · ขาดอีก ~${shortfallZeny.toLocaleString()} z)`;
    } else if (totalMarket.qty < need) {
      waitTxt = `รอคนตั้งขายให้ครบ ${need.toLocaleString()} Token (ในตลาดมี ${totalMarket.qty.toLocaleString()} Token)`;
    } else {
      const missingForFull = Math.max(1, neededZeny - budget);
      waitTxt = `รอเงินครบซื้อทีเดียว ${need.toLocaleString()} Token (มีใช้ได้ ${budget.toLocaleString()} / ~${neededZeny.toLocaleString()} z · ขาดอีก ~${missingForFull.toLocaleString()} z)`;
    }
    return Object.assign(base, consMeta, { action: 'wait', need, text: waitTxt });
  }
  const maxZeny = Math.min(budget, Math.ceil(w.zeny * 1.01));
  return Object.assign(base, consMeta, { action: 'buy', need, qty: w.qty, maxZeny, estZeny: w.zeny, text: 'ซื้อทีเดียว ' + w.qty.toLocaleString() + ' Token (~' + w.zeny.toLocaleString() + ' z)' });
}

function sanitizeSettings(s) {
  s = s || {};
  const reserve = Math.floor(Number(s.reserveZeny));
  const lead = Number(s.leadDays);
  const underH = Number(s.consolidateUnderHours);
  const keepZ = Math.floor(Number(s.consolidateKeepZeny));
  return {
    reserveZeny: Number.isFinite(reserve) && reserve >= 0 ? Math.min(reserve, 2e9) : DEFAULTS.reserveZeny,
    planId: typeof s.planId === 'string' && /^[\w-]{1,20}$/.test(s.planId) ? s.planId : DEFAULTS.planId,
    leadDays: Number.isFinite(lead) && lead >= 0 && lead <= 30 ? lead : DEFAULTS.leadDays,
    prebuyNextRound: s.prebuyNextRound !== undefined ? Boolean(s.prebuyNextRound) : DEFAULTS.prebuyNextRound,
    requireGearComplete: s.requireGearComplete !== undefined ? Boolean(s.requireGearComplete) : DEFAULTS.requireGearComplete,
    consolidateBeforeExpire: s.consolidateBeforeExpire !== undefined ? Boolean(s.consolidateBeforeExpire) : DEFAULTS.consolidateBeforeExpire,
    consolidateUnderHours: Number.isFinite(underH) && underH > 0 && underH <= 720 ? underH : DEFAULTS.consolidateUnderHours,
    consolidateKeepZeny: Number.isFinite(keepZ) && keepZ >= 0 ? Math.min(keepZ, 2e9) : DEFAULTS.consolidateKeepZeny
  };
}

function readBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.setEncoding && req.setEncoding('utf8');
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve(null); } });
  });
}

// ---------------------------------------------------------------- service
function createPremiumService(opts) {
  const { loadProfiles, evalProfilePort } = opts;
  const dataFile = opts.dataFile || path.join(__dirname, 'data', 'premium.json');
  const isBusy = opts.isBusy || (() => false);
  const queryProfileState = opts.queryProfileState || null;
  const startPremiumConsolidation = opts.startPremiumConsolidation || null;
  const stopPremiumConsolidation = opts.stopPremiumConsolidation || null;
  const getConsolidationStatus = opts.getConsolidationStatus || null;
  const now = opts.now || (() => Date.now());
  const log = opts.log || ((...a) => console.log('[Premium]', ...a));
  const T = Object.assign({}, TIMING, opts.timing || {});

  let settings = Object.assign({}, DEFAULTS);
  let clients = {}; // profileId -> { enabled, gatePlan, history: [] }
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    settings = sanitizeSettings(raw.settings);
    clients = raw.clients && typeof raw.clients === 'object' ? raw.clients : {};
  } catch (e) { /* first run */ }

  const runtime = new Map(); // profileId -> { snap, decision, at, buyAt, activateAt, lastError, lastPartialConsolidateAt, lastConsolidateFailAt }
  let market = null;
  let lastConsolidationSummary = null;
  let ticking = false, timer = null;

  function save() {
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      const tmp = dataFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ settings, clients }, null, 2));
      fs.renameSync(tmp, dataFile);
    } catch (e) { log('save failed', e.message); }
  }
  const cl = id => { if (!clients[id]) clients[id] = { enabled: false, gatePlan: null, history: [] }; if (!Array.isArray(clients[id].history)) clients[id].history = []; return clients[id]; };
  const rt = id => {
    if (!runtime.has(id)) {
      runtime.set(id, {
        snap: null,
        decision: null,
        at: 0,
        buyAt: 0,
        activateAt: 0,
        lastError: null,
        lastPartialConsolidateAt: 0,
        lastConsolidateFailAt: 0
      });
    }
    return runtime.get(id);
  };
  function remember(id, text, ok) {
    const c = cl(id);
    c.history.unshift({ at: now(), text, ok: ok !== false });
    c.history = c.history.slice(0, 20);
    save();
  }

  // Non-zeny blockers (Set Gear not completed when requireGearComplete is on, Base/Job level not reached, pending trigger actions) must NEVER be
  // bypassed by a latched gatePlan — only pure zeny triggers ('เงิน ... z') stay latched after buying Token lowers zeny.
  function hasNonZenyBlock(plan) {
    const ep = effectivePlan(plan, settings);
    if (!ep) return false;
    if (ep.gearBlocked) return true;
    const blocked = Array.isArray(ep.blocked) ? ep.blocked : [];
    return blocked.some(b => !/^เงิน\s[\d,]+\s*z$/.test(String(b || '').trim()));
  }

  // Plan gate with latch: once every trigger (and Set Gear when requireGearComplete is on) of plan X passed, X stays open (zeny triggers flip back after buying)
  function gateOpen(id, snap) {
    if (!snap || !snap.ok) return false;
    const c = cl(id);
    const ep = effectivePlan(snap.plan, settings);
    if (!ep) return true;
    if (hasNonZenyBlock(ep)) {
      if (c.gatePlan && c.gatePlan === ep.id) { c.gatePlan = null; save(); }
      return false;
    }
    if (c.gatePlan && c.gatePlan === ep.id) return true;
    if (!ep.blocked || !ep.blocked.length) { c.gatePlan = ep.id; save(); return true; }
    return false;
  }

  function recomputeDecisions() {
    for (const [id, R] of runtime.entries()) {
      const c = clients[id];
      if (!c || !c.enabled || !R || !R.snap) continue;
      const d = decide(R.snap, settings, gateOpen(id, R.snap), now(), T);
      if (R.snap.busy && R.snap.busy.length && (d.action === 'buy' || d.action === 'activate')) {
        d.action = 'wait';
        d.text = 'รอบอทว่าง (' + R.snap.busy[0] + ')';
      }
      R.decision = d;
    }
  }

  async function evalOk(port, code, timeoutMs) {
    const r = await evalProfilePort(port, code, timeoutMs);
    const res = r && r.result;
    return { ok: Boolean(r && r.success !== false && res && res.success !== false), result: res, error: (res && res.error) || (r && r.error) || null };
  }

  async function handleClient(p, readOnly) {
    const R = rt(p.id);
    if (!p.debugPort) { R.snap = null; R.decision = { action: 'offline', text: 'ออฟไลน์' }; return; }
    const r = await evalProfilePort(p.debugPort, READ_JS, T.readTimeoutMs);
    const snap = r && r.success !== false && r.result && typeof r.result === 'object' ? r.result : null;
    R.snap = snap; R.at = now();
    if (snap && snap.exchange) {
      market = {
        bestAsk: snap.exchange.bestAsk,
        bestBid: snap.exchange.bestBid || null,
        plans: snap.exchange.plans,
        feePercent: snap.exchange.feePercent,
        at: now()
      };
      R.hasSellOrder = Array.isArray(snap.exchange.askOrders) && snap.exchange.askOrders.length > 0;
      if (Number(snap.exchange.claimedZeny) > 0) {
        remember(p.id, 'รับเงินจากการขาย Token เข้าตัว +' + Number(snap.exchange.claimedZeny).toLocaleString() + ' z', true);
      }
    }
    if (readOnly || !(clients[p.id] && clients[p.id].enabled)) {
      R.decision = null;
      return;
    }
    const d = decide(snap, settings, gateOpen(p.id, snap), now(), T);
    R.decision = d;
    if (snap && snap.busy && snap.busy.length && (d.action === 'buy' || d.action === 'activate')) { d.action = 'wait'; d.text = 'รอบอทว่าง (' + snap.busy[0] + ')'; return; }
    if (d.action === 'buy') {
      if (now() - R.buyAt < T.buyCooldownMs) return;
      R.buyAt = now();
      const res = await evalOk(p.debugPort, ACTIONS.buy(d.qty, d.maxZeny, d.target), T.actTimeoutMs);
      if (res.ok) {
        remember(p.id, 'ซื้อ ' + (res.result.after - res.result.before) + ' Token (' + res.result.before + ' → ' + res.result.after + ')');
        R.lastError = null;
        if (snap && snap.exchange && res.result && res.result.after != null) {
          snap.exchange.tokens = Number(res.result.after) || snap.exchange.tokens;
          snap.zeny = Math.max(0, (Number(snap.zeny) || 0) - (Number(d.estZeny) || 0));
          R.decision = decide(snap, settings, gateOpen(p.id, snap), now(), T);
        }
      } else {
        R.lastError = res.error;
        if (res.error !== 'Token พอแล้ว') remember(p.id, 'ซื้อ Token ไม่สำเร็จ: ' + (res.error || 'ไม่ทราบสาเหตุ'), false);
      }
    } else if (d.action === 'activate') {
      if (now() - R.activateAt < T.activateCooldownMs) return;
      R.activateAt = now();
      const res = await evalOk(p.debugPort, ACTIONS.activate(d.plan.id, d.plan.tokens), T.actTimeoutMs);
      if (res.ok) {
        remember(p.id, (d.active ? 'ต่อ' : 'ปลดล็อค') + ' Premium ' + d.plan.days + ' วัน · ถึง ' + new Date(toMs(res.result.premiumUntil)).toLocaleString('th-TH'));
        R.lastError = null;
        if (snap && snap.exchange && res.result) {
          if (res.result.premiumUntil) snap.exchange.premiumUntil = res.result.premiumUntil;
          if (res.result.tokens != null) snap.exchange.tokens = Number(res.result.tokens);
          R.decision = decide(snap, settings, gateOpen(p.id, snap), now(), T);
        }
      } else {
        R.lastError = res.error;
        remember(p.id, 'ซื้อ Premium ไม่สำเร็จ: ' + (res.error || 'ไม่ทราบสาเหตุ'), false);
      }
    }
  }

  async function readSenderCandidateInfo(p) {
    if (!p || !p.debugPort) return null;
    if (typeof queryProfileState === 'function') {
      try {
        const st = await queryProfileState(p);
        if (st && typeof st.zeny === 'number') {
          return {
            zeny: st.zeny,
            hasPremium: st.hasPremium !== undefined ? Boolean(st.hasPremium) : (Number(p.lastPremiumUntil || 0) > now()),
            charName: st.charName || p.lastCharName || p.name
          };
        }
      } catch (e) {}
    }
    const R = runtime.get(p.id);
    if (R && R.snap && R.snap.ok && typeof R.snap.zeny === 'number') {
      const until = R.snap.exchange ? toMs(R.snap.exchange.premiumUntil) : Number(p.lastPremiumUntil || 0);
      return {
        zeny: R.snap.zeny,
        hasPremium: until > now(),
        charName: R.snap.name || p.lastCharName || p.name
      };
    }
    return null;
  }

  async function checkAndRunPremiumConsolidation(profiles, triggerOpts) {
    triggerOpts = triggerOpts || {};
    const forceProfileId = triggerOpts.profileId ? String(triggerOpts.profileId) : null;
    const isManualForce = Boolean(triggerOpts.force);
    if (!settings.consolidateBeforeExpire && !isManualForce) {
      return { ok: false, started: false, reason: 'disabled' };
    }
    if (isBusy()) {
      return { ok: false, started: false, reason: 'busy', error: 'ระบบกำลังรวมเงินหรืออัปเดตอยู่ในขณะนี้' };
    }
    if (typeof startPremiumConsolidation !== 'function') {
      return { ok: false, started: false, reason: 'no-handler', error: 'ระบบรวมเงินไม่พร้อมใช้งาน' };
    }

    const underHours = Math.max(0.5, Number(settings.consolidateUnderHours) || DEFAULTS.consolidateUnderHours);
    const underMs = underHours * HOUR;
    const keepZeny = Math.max(0, Math.floor(Number(settings.consolidateKeepZeny) || 0));

    let urgentList = [];
    if (forceProfileId) {
      const fp = profiles.find(x => x.id === forceProfileId);
      if (!fp || !fp.debugPort) return { ok: false, started: false, error: 'จอที่เลือกไม่ได้ออนไลน์อยู่' };
      const R = rt(fp.id);
      if (!R.snap || !R.snap.ok) {
        try { await handleClient(fp, !Boolean(clients[fp.id] && clients[fp.id].enabled)); } catch (e) {}
      }
      if (!R.snap || !R.snap.ok || !R.snap.exchange) {
        return { ok: false, started: false, error: 'อ่านข้อมูลตลาด Token ของตัวละครไม่ได้' };
      }
      urgentList = [fp];
    } else {
      urgentList = profiles.filter(p => {
        if (!p || !p.debugPort || !(clients[p.id] && clients[p.id].enabled)) return false;
        const R = rt(p.id);
        const snap = R.snap;
        if (!snap || !snap.ok || !snap.exchange) return false;
        if (!gateOpen(p.id, snap)) return false;
        if (snap.busy && snap.busy.length > 0) return false;
        const d = R.decision || decide(snap, settings, true, now(), T);
        return Boolean(d && d.inConsolidateWindow && d.needsConsolidation && d.shortfallZeny > 0);
      });
    }

    if (!urgentList.length) {
      lastConsolidationSummary = {
        at: now(),
        urgentCount: 0,
        keepZeny,
        underHours
      };
      return { ok: false, started: false, reason: 'no-urgent-client', error: `ยังไม่มีจอที่เปิดไว้ที่เหลือเวลา VIP ต่ำกว่า ${underHours} ชม. และขาดเงินซื้อ Token` };
    }

    urgentList.sort((a, b) => {
      const ra = rt(a.id), rb = rt(b.id);
      const ua = toMs(ra.snap && ra.snap.exchange && ra.snap.exchange.premiumUntil);
      const ub = toMs(rb.snap && rb.snap.exchange && rb.snap.exchange.premiumUntil);
      const remA = ua > now() ? ua - now() : 0;
      const remB = ub > now() ? ub - now() : 0;
      if (remA !== remB) return remA - remB;
      const sfA = (ra.decision && ra.decision.shortfallZeny) || 0;
      const sfB = (rb.decision && rb.decision.shortfallZeny) || 0;
      return sfA - sfB;
    });

    const recvProfile = urgentList[0];
    const R = rt(recvProfile.id);
    const snap = R.snap;
    const ex = snap.exchange;
    const plan = (ex.plans || []).find(pl => pl.id === settings.planId) || (ex.plans || [])[0] || { id: '7d', days: 7, tokens: 1000 };
    const until = toMs(ex.premiumUntil);
    const activeVip = until > now();
    if (!activeVip) {
      return { ok: false, started: false, reason: 'receiver-no-vip', error: `ตัวรับเงิน (${snap.name || recvProfile.name}) ไม่มีสถานะ VIP จึงรับเทรดในเกมไม่ได้` };
    }

    const curTokens = Number(ex.tokens) || 0;
    const needTokens = Math.max(0, plan.tokens - curTokens);
    if (needTokens <= 0) {
      return { ok: false, started: false, reason: 'tokens-already-full', error: 'มี Token ครบตามแพ็กเกจแล้ว' };
    }

    if (!isManualForce && R.lastConsolidateFailAt && (now() - R.lastConsolidateFailAt < T.failConsolidateCooldownMs)) {
      return { ok: false, started: false, reason: 'fail-cooldown' };
    }

    const neededZeny = estimateTokensZenyCost(ex, needTokens);
    if (neededZeny <= 0 || !(ex.asks && ex.asks.length)) {
      if (R.decision) {
        R.decision.text = `รอรวมเงินซื้อ VIP (< ${underHours} ชม.): ยังไม่มีคนตั้งขาย Token ในตลาด`;
      }
      return { ok: false, started: false, reason: 'no-market-asks', error: 'ยังไม่มีคนตั้งขาย Token ในตลาด' };
    }
    const reserve = Math.max(0, Number(settings.reserveZeny) || 0);
    const requiredTotalZeny = Math.ceil(neededZeny * 1.01);
    const ownUsable = Math.max(0, (Number(snap.zeny) || 0) - reserve);
    const shortfallZeny = Math.max(0, requiredTotalZeny - ownUsable);
    if (shortfallZeny <= 0 && !isManualForce) {
      return { ok: false, started: false, reason: 'enough-own-zeny' };
    }

    const otherProfiles = profiles.filter(x => x && x.id !== recvProfile.id && x.debugPort);
    const senderCandidates = [];
    for (const s of otherProfiles) {
      const info = await readSenderCandidateInfo(s);
      if (!info || !info.hasPremium) continue;
      const transferable = Math.max(0, Math.floor((Number(info.zeny) || 0) - keepZeny));
      if (transferable > 0) {
        senderCandidates.push({
          profile: s,
          zeny: info.zeny,
          transferable,
          charName: info.charName
        });
      }
    }

    senderCandidates.sort((a, b) => b.transferable - a.transferable);
    const totalTransferable = senderCandidates.reduce((sum, c) => sum + c.transferable, 0);
    const recvDisplayName = snap.name || recvProfile.lastCharName || recvProfile.name;
    const canFinishFullVip = totalTransferable >= shortfallZeny;
    const missingZeny = Math.max(0, shortfallZeny - totalTransferable);

    lastConsolidationSummary = {
      at: now(),
      urgentCount: urgentList.length,
      receiverId: recvProfile.id,
      receiverName: recvDisplayName,
      needTokens,
      neededZeny: requiredTotalZeny,
      ownUsable,
      shortfallZeny,
      totalTransferable,
      missingZeny,
      readyToConsolidate: canFinishFullVip,
      senderCount: senderCandidates.length,
      keepZeny,
      underHours
    };

    if (!senderCandidates.length || totalTransferable <= 0) {
      if (R.decision) {
        R.decision.text = `รอเงินรวมครบก้อนเดียว (< ${underHours} ชม.): จออื่นยังไม่มีเงินเกิน ${keepZeny.toLocaleString()} z (ขาดอีก ~${shortfallZeny.toLocaleString()} z)`;
      }
      return {
        ok: false,
        started: false,
        reason: 'no-senders-with-excess-zeny',
        error: `ไม่มีจออื่นที่มี VIP และมีเงินเกิน ${keepZeny.toLocaleString()} z ให้ดึงมารวม (ขาดอีก ~${shortfallZeny.toLocaleString()} z)`
      };
    }

    const allowPartial = Boolean(triggerOpts.allowPartial);
    if (!canFinishFullVip && !allowPartial) {
      if (R.decision) {
        R.decision.text = `รอเงินรวมครบก้อนเดียว (< ${underHours} ชม.): ดึงจากจออื่นได้ ${totalTransferable.toLocaleString()} / ขาดอีก ${shortfallZeny.toLocaleString()} z (ยังขาดอีก ~${missingZeny.toLocaleString()} z)`;
      }
      return {
        ok: false,
        started: false,
        reason: 'waiting-for-full-zeny',
        error: `เงินรวมทุกจอยังไม่พอซื้อ VIP ครบแพ็กเกจ (${recvDisplayName}: ดึงจากจออื่นได้ ${totalTransferable.toLocaleString()} / ขาดอีก ${shortfallZeny.toLocaleString()} z · ยังขาดอีก ~${missingZeny.toLocaleString()} z)`,
        totalTransferable,
        shortfallZeny,
        missingZeny
      };
    }

    const targetCollect = Math.ceil(shortfallZeny * 1.25) + reserve;
    const selectedSenders = [];
    let accZeny = 0;
    let extraBackups = 0;
    for (const cand of senderCandidates) {
      selectedSenders.push(cand.profile);
      if (accZeny >= targetCollect) {
        extraBackups++;
        if (extraBackups >= 2) break;
      }
      accZeny += cand.transferable;
    }

    remember(
      recvProfile.id,
      `🤝 เริ่มรวมเงินซื้อ VIP (< ${underHours} ชม.) จาก ${selectedSenders.length} จอ · เหลือติดตัวคนโอน ${keepZeny.toLocaleString()} z (ขาดอีก ~${shortfallZeny.toLocaleString()} z)`,
      true
    );
    if (R.decision) {
      R.decision.action = 'consolidate';
      R.decision.text = `กำลังรวมเงินซื้อ VIP จาก ${selectedSenders.length} จอ...`;
    }

    const consolidationReserve = Math.min(Math.max(0, Number(settings.reserveZeny) || 0), keepZeny);

    const startRes = await startPremiumConsolidation({
      receiverProfile: recvProfile,
      senderProfiles: selectedSenders,
      keepZeny,
      needTokens,
      planId: plan.id,
      planDays: plan.days,
      planTokens: plan.tokens,
      underHours,
      onAfterSenderTrade: async (receiverProf, tradeStats) => {
        if (!tradeStats || (tradeStats.movedZeny <= 0 && !tradeStats.isLastSender)) {
          return { stopConsolidation: false, activated: false, bought: 0 };
        }
        await new Promise(r => setTimeout(r, 700));
        const fb = await forceBuy(receiverProf, {
          capToPlanTokens: true,
          ignoreReserve: false,
          autoActivate: true,
          customReserveZeny: consolidationReserve
        });
        const newUntil = toMs(rt(receiverProf.id).snap && rt(receiverProf.id).snap.exchange && rt(receiverProf.id).snap.exchange.premiumUntil);
        const gotVip = Boolean(fb.activated || (newUntil > now() && (newUntil - now() > underMs)));
        if (gotVip) {
          R.lastPartialConsolidateAt = 0;
          R.lastConsolidateFailAt = 0;
          remember(
            receiverProf.id,
            `🎉 รวมเงินและต่ออายุ VIP สำเร็จ! (รับเงินรวม ${Number(tradeStats.totalTransferredZeny || 0).toLocaleString()} z) → หยุดรวมเงินทันที`,
            true
          );
          return {
            stopConsolidation: true,
            activated: true,
            bought: fb.bought || 0,
            tokens: fb.tokens,
            message: fb.message
          };
        }
        return {
          stopConsolidation: false,
          activated: false,
          bought: fb.bought || 0,
          tokens: fb.tokens,
          message: fb.message
        };
      },
      onConsolidationFinished: async (finishStats) => {
        finishStats = finishStats || {};
        if (finishStats.activated) {
          R.lastPartialConsolidateAt = 0;
          R.lastConsolidateFailAt = 0;
          return;
        }
        if (Number(finishStats.totalTransferredZeny) > 0) {
          try {
            const finalFb = await forceBuy(recvProfile, {
              capToPlanTokens: true,
              ignoreReserve: false,
              autoActivate: true,
              customReserveZeny: consolidationReserve
            });
            if (finalFb && finalFb.activated) {
              R.lastPartialConsolidateAt = 0;
              R.lastConsolidateFailAt = 0;
              return;
            }
          } catch (e) {}
        }
        R.lastConsolidateFailAt = now();
      }
    });

    return Object.assign({
      ok: Boolean(startRes && startRes.started !== false),
      started: Boolean(startRes && startRes.started !== false),
      receiverId: recvProfile.id,
      receiverName: recvDisplayName,
      senderCount: selectedSenders.length,
      needTokens,
      shortfallZeny,
      totalTransferable,
      message: `เริ่มรวมเงินให้ ${recvDisplayName} จาก ${selectedSenders.length} จอ (เหลือเงินติดตัวคนโอน ${keepZeny.toLocaleString()} z)`
    }, startRes || {});
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const profiles = loadProfiles();
      const enabled = profiles.filter(p => clients[p.id] && clients[p.id].enabled);
      const sellWatching = profiles.filter(p => !enabled.includes(p) && p.debugPort && rt(p.id).hasSellOrder);
      for (const p of profiles) if (!enabled.includes(p)) { const R = rt(p.id); R.decision = null; }
      if (!enabled.length && !sellWatching.length) return;
      if (isBusy()) { for (const p of enabled) rt(p.id).decision = { action: 'wait', text: 'Manager กำลังอัปเดต / รวมเงิน — รอก่อน' }; return; }
      for (const p of enabled) {
        try { await handleClient(p, false); } catch (e) { log('client', p.name || p.id, e.message); }
      }
      for (const p of sellWatching) {
        try { await handleClient(p, true); } catch (e) { log('client-sell-watch', p.name || p.id, e.message); }
      }
      if (settings.consolidateBeforeExpire && !isBusy()) {
        try {
          await checkAndRunPremiumConsolidation(profiles, { force: false });
        } catch (e) {
          log('auto-consolidate', e.message);
        }
      }
    } finally { ticking = false; }
  }

  async function scanAllOnline() {
    const profiles = loadProfiles().filter(p => p && p.debugPort);
    for (const p of profiles) {
      const isEn = Boolean(clients[p.id] && clients[p.id].enabled);
      try { await handleClient(p, !isEn); } catch (e) {}
    }
  }

  async function forceBuy(p, opts) {
    opts = opts || {};
    if (!p || !p.debugPort) return { ok: false, error: 'จอนี้ไม่ได้ออนไลน์อยู่' };
    const R = rt(p.id);
    const r = await evalProfilePort(p.debugPort, READ_JS, T.readTimeoutMs);
    const snap = r && r.success !== false && r.result && typeof r.result === 'object' ? r.result : null;
    if (snap) {
      R.snap = snap;
      R.at = now();
      if (snap.exchange) market = { bestAsk: snap.exchange.bestAsk, plans: snap.exchange.plans, feePercent: snap.exchange.feePercent, at: now() };
    }
    if (!snap || !snap.ok) return { ok: false, error: 'อ่านสถานะตัวละครไม่ได้ (อาจยังไม่ได้เข้าเกม)' };
    const ex = snap.exchange;
    if (!ex) return { ok: false, error: 'อ่านตลาด Token ในเกมไม่ได้' };

    const plan = (ex.plans || []).find(pl => pl.id === (opts.planId || settings.planId)) || (ex.plans || [])[0] || { id: '7d', days: 7, tokens: 1000 };
    const curTokensAtStart = Number(ex.tokens) || 0;
    const wantQty = opts.capToPlanTokens
      ? Math.max(0, plan.tokens - curTokensAtStart)
      : Math.max(0, Math.min(100000, Math.floor(Number(opts.qty) || 0)));
    const ignoreReserve = Boolean(opts.ignoreReserve);
    const autoActivate = opts.autoActivate !== false;
    const reserve = ignoreReserve
      ? 0
      : (opts.customReserveZeny != null ? Math.max(0, Number(opts.customReserveZeny) || 0) : Math.max(0, Number(settings.reserveZeny) || 0));
    const budget = Math.max(0, (Number(snap.zeny) || 0) - reserve);

    let bought = 0;
    let tokensNow = curTokensAtStart;
    let buyError = null;
    let spentEst = 0;

    if (wantQty > 0) {
      const w = walkAsks(ex.asks, wantQty, budget);
      if (w.qty <= 0) {
        if (!ex.asks || !ex.asks.length) {
          buyError = 'ไม่มีคนตั้งขาย Token ในตลาดตอนนี้';
        } else if (budget <= 0) {
          buyError = 'เงินไม่พอ (หักเงินสำรอง ' + reserve.toLocaleString() + ' z แล้วไม่เหลือเงินซื้อ)';
        } else {
          const cheapest = ex.bestAsk || (ex.asks[0] && ex.asks[0].price) || 0;
          buyError = 'เงินไม่พอซื้อแม้แต่ 1 Token (ใช้ได้ ' + budget.toLocaleString() + ' z · ราคาต่ำสุด ' + Number(cheapest).toLocaleString() + ' z)';
        }
      } else {
        const maxZeny = Math.min(budget, Math.ceil(w.zeny * 1.01));
        const targetCap = tokensNow + w.qty;
        R.buyAt = now();
        const res = await evalOk(p.debugPort, ACTIONS.buy(w.qty, maxZeny, targetCap), T.actTimeoutMs);
        if (res.ok && res.result) {
          bought = Math.max(0, (Number(res.result.after) || 0) - (Number(res.result.before) || 0));
          tokensNow = Number(res.result.after) || tokensNow;
          spentEst = w.zeny;
          ex.tokens = tokensNow;
          snap.zeny = Math.max(0, (Number(snap.zeny) || 0) - w.zeny);
          const note = bought < wantQty
            ? `บังคับซื้อ ${bought}/${wantQty} Token (เท่าที่เงินพอ · ${res.result.before} → ${res.result.after})`
            : `บังคับซื้อ ${bought} Token (${res.result.before} → ${res.result.after})`;
          remember(p.id, note, true);
          R.lastError = null;
        } else {
          buyError = res.error || 'ซื้อ Token ไม่สำเร็จ';
          R.lastError = buyError;
          remember(p.id, 'บังคับซื้อไม่สำเร็จ: ' + buyError, false);
        }
      }
    }

    let activated = false;
    let activateError = null;
    if (autoActivate && plan && tokensNow >= plan.tokens && (bought > 0 || wantQty === 0 || opts.capToPlanTokens || !(toMs(ex.premiumUntil) > now()))) {
      const wasActive = toMs(ex.premiumUntil) > now();
      R.activateAt = now();
      const actRes = await evalOk(p.debugPort, ACTIONS.activate(plan.id, plan.tokens), T.actTimeoutMs);
      if (actRes.ok && actRes.result) {
        activated = true;
        tokensNow = actRes.result.tokens != null ? Number(actRes.result.tokens) : (tokensNow - plan.tokens);
        ex.tokens = tokensNow;
        ex.premiumUntil = actRes.result.premiumUntil;
        remember(p.id, 'บังคับ' + (wasActive ? 'ต่อ' : 'ปลดล็อค') + ' Premium ' + plan.days + ' วัน · ถึง ' + new Date(toMs(actRes.result.premiumUntil)).toLocaleString('th-TH'), true);
        R.lastError = null;
      } else {
        activateError = actRes.error || 'ปลดล็อค Premium ไม่สำเร็จ';
        if (!bought) {
          R.lastError = activateError;
          remember(p.id, 'บังคับซื้อ Premium ไม่สำเร็จ: ' + activateError, false);
        }
      }
    }

    if (cl(p.id).enabled) {
      R.decision = decide(R.snap, settings, gateOpen(p.id, R.snap), now(), T);
    }

    if (bought === 0 && !activated) {
      return { ok: false, error: buyError || activateError || 'ไม่สามารถซื้อได้' };
    }
    const msgParts = [];
    if (bought > 0) {
      msgParts.push(
        bought < wantQty
          ? `ซื้อได้ ${bought.toLocaleString()} Token (จากที่สั่ง ${wantQty.toLocaleString()} · ซื้อเท่าที่เงินพอ)`
          : `ซื้อสำเร็จ ${bought.toLocaleString()} Token`
      );
    }
    if (activated) {
      msgParts.push(`ปลดล็อค/ต่อ Premium ${plan.days} วันเรียบร้อย`);
    }
    return {
      ok: true,
      profileId: p.id,
      wantQty,
      bought,
      spentEst,
      activated,
      tokens: tokensNow,
      message: msgParts.join(' · ')
    };
  }

  async function forceSell(p, opts) {
    opts = opts || {};
    if (!p || !p.debugPort) return { ok: false, error: 'จอนี้ไม่ได้ออนไลน์อยู่' };
    const R = rt(p.id);
    const wantQty = Math.max(0, Math.min(100000, Math.floor(Number(opts.qty) || 0)));
    const wantPrice = Math.max(0, Math.floor(Number(opts.price) || 0));
    const disableAuto = opts.disableAuto !== false;

    const res = await evalOk(p.debugPort, ACTIONS.sell(wantQty, wantPrice), T.actTimeoutMs);
    const sr = res.result || {};
    if (!res.ok) {
      const err = res.error || sr.error || 'ตั้งขาย Token ไม่สำเร็จ';
      if (opts.silentIfZero && (err === 'ไม่มี Token ในตัวละครนี้' || sr.before === 0)) {
        if (!R.snap) {
          try { await handleClient(p, !Boolean(clients[p.id] && clients[p.id].enabled)); } catch (e) {}
        }
        return { ok: false, skippedZero: true, profileId: p.id, error: err };
      }
      R.lastError = err;
      remember(p.id, 'ตั้งขาย Token ไม่สำเร็จ: ' + err, false);
      return { ok: false, profileId: p.id, error: err };
    }

    const sold = Number(sr.sold) || 0;
    const price = Number(sr.price) || 0;
    const netZeny = Number(sr.netZeny) || 0;
    const tokensNow = sr.after != null ? Number(sr.after) : 0;
    const claimedNow = Number(sr.claimedZeny) || 0;
    R.hasSellOrder = Array.isArray(sr.askOrders) && sr.askOrders.length > 0;
    R.lastError = null;

    if (disableAuto && clients[p.id] && clients[p.id].enabled) {
      cl(p.id).enabled = false;
      R.decision = null;
      save();
    }

    try { await handleClient(p, !Boolean(clients[p.id] && clients[p.id].enabled)); } catch (e) {
      if (R.snap && R.snap.exchange) {
        R.snap.exchange.tokens = tokensNow;
        if (Array.isArray(sr.askOrders)) R.snap.exchange.askOrders = sr.askOrders;
      }
    }

    const note = `ตั้งขาย ${sold.toLocaleString()} Token @ ${price.toLocaleString()} z (~${netZeny.toLocaleString()} z หลังหักภาษี${claimedNow > 0 ? ' · รับทันที +' + claimedNow.toLocaleString() + ' z' : ''})`;
    remember(p.id, note, true);

    return {
      ok: true,
      profileId: p.id,
      name: p.name,
      charName: (R.snap && R.snap.name) || p.lastCharName || p.name,
      sold,
      price,
      netZeny,
      claimedZeny: claimedNow,
      tokens: tokensNow,
      message: `ตั้งขายสำเร็จ ${sold.toLocaleString()} Token ราคา ${price.toLocaleString()} z/Token (~${netZeny.toLocaleString()} z)`
    };
  }

  async function forceSellAll(opts) {
    opts = opts || {};
    const profiles = loadProfiles().filter(p => p && p.debugPort);
    if (!profiles.length) return { ok: false, error: 'ไม่มีหน้าจอที่ออนไลน์อยู่' };
    const wantPrice = Math.max(0, Math.floor(Number(opts.price) || 0));
    const disableAuto = opts.disableAuto !== false;

    let soldClients = 0;
    let totalSoldTokens = 0;
    let totalNetZeny = 0;
    let skippedZero = 0;
    let priceUsed = wantPrice || (market && market.bestAsk) || 0;
    const results = [];
    const errors = [];

    for (const p of profiles) {
      try {
        const r = await forceSell(p, { qty: 0, price: wantPrice, disableAuto, silentIfZero: true });
        results.push(r);
        if (r.ok) {
          soldClients++;
          totalSoldTokens += Number(r.sold) || 0;
          totalNetZeny += Number(r.netZeny) || 0;
          if (r.price) priceUsed = r.price;
        } else if (r.skippedZero) {
          skippedZero++;
        } else if (r.error) {
          errors.push((p.lastCharName || p.name) + ': ' + r.error);
        }
      } catch (e) {
        errors.push((p.lastCharName || p.name) + ': ' + e.message);
      }
    }

    if (soldClients === 0) {
      const errMsg = errors.length
        ? ('ตั้งขายไม่สำเร็จ: ' + errors.slice(0, 3).join(', '))
        : 'ไม่มีตัวละครที่ออนไลน์อยู่ที่มี Token ให้ขาย (0 Token ทุกจอ)';
      return { ok: false, soldClients: 0, totalSoldTokens: 0, totalNetZeny: 0, skippedZero, error: errMsg, results };
    }

    return {
      ok: true,
      soldClients,
      totalSoldTokens,
      totalNetZeny,
      priceUsed,
      skippedZero,
      results,
      message: `ตั้งขายสำเร็จ ${soldClients} ตัวละคร · รวม ${totalSoldTokens.toLocaleString()} Token @ ${Number(priceUsed).toLocaleString()} z (~${totalNetZeny.toLocaleString()} z)`
    };
  }

  function view() {
    const profiles = loadProfiles();
    const reserve = Math.max(0, Number(settings.reserveZeny) || 0);
    const liveConsolidation = typeof getConsolidationStatus === 'function' ? getConsolidationStatus() : null;
    return {
      success: true,
      settings,
      market,
      consolidation: liveConsolidation,
      consolidationSummary: lastConsolidationSummary,
      clients: profiles.map(p => {
        const c = clients[p.id] || { enabled: false, history: [] };
        const R = runtime.get(p.id) || {};
        const s = R.snap, d = R.decision;
        const ex = s && s.exchange;
        const ep = s && s.plan ? effectivePlan(s.plan, settings) : null;
        const zeny = s && s.ok ? s.zeny : null;
        const maxBuyWithReserve = ex && ex.asks && zeny != null ? walkAsks(ex.asks, 100000, Math.max(0, zeny - reserve)) : null;
        const maxBuyAllZeny = ex && ex.asks && zeny != null ? walkAsks(ex.asks, 100000, Math.max(0, zeny)) : null;
        const askOrders = ex && Array.isArray(ex.askOrders) ? ex.askOrders : [];
        return {
          id: p.id, name: p.name, charName: (s && s.name) || p.lastCharName || null, charClass: p.lastCharClass || null,
          enabled: !!c.enabled, online: !!(s && s.ok), hasPort: !!p.debugPort,
          zeny, level: s && s.ok ? s.level : null,
          tokens: ex ? ex.tokens : null, premiumUntil: ex ? toMs(ex.premiumUntil) || null : null,
          askOrders,
          target: d && d.target != null ? d.target : null, cost: d && d.plan ? d.plan.tokens : null,
          inConsolidateWindow: Boolean(d && d.inConsolidateWindow),
          needsConsolidation: Boolean(d && d.needsConsolidation),
          shortfallZeny: d && d.shortfallZeny != null ? d.shortfallZeny : null,
          maxBuyWithReserve, maxBuyAllZeny,
          status: d ? d.action : (c.enabled ? 'pending' : 'off'), statusText: d ? d.text : (c.enabled ? 'รอรอบตรวจถัดไป' : 'ปิดอยู่'),
          planName: ep ? ep.name : null, planBlocked: ep && !(c.gatePlan && c.gatePlan === ep.id && !hasNonZenyBlock(ep)) ? ep.blocked : [],
          lastError: R.lastError || null, checkedAt: R.at || null, history: (c.history || []).slice(0, 5)
        };
      })
    };
  }

  async function handleRoute(req, res, pathname, sendJSON) {
    if (!pathname.startsWith('/api/premium')) return false;
    if (pathname === '/api/premium' && req.method === 'GET') { sendJSON(view()); return true; }
    if (req.method !== 'POST') return false;
    const body = (await readBody(req)) || {};
    if (pathname === '/api/premium/settings') {
      settings = sanitizeSettings(Object.assign({}, settings, body));
      save();
      recomputeDecisions();
      if (settings.consolidateBeforeExpire) {
        setTimeout(() => tick().catch(() => {}), 80);
      }
      sendJSON(view());
      return true;
    }
    if (pathname === '/api/premium/toggle') {
      const id = String(body.profileId || '');
      const ids = id === '*' ? loadProfiles().map(p => p.id) : [id];
      const known = new Set(loadProfiles().map(p => p.id));
      if (!ids.length || ids.some(x => !known.has(x))) { sendJSON({ success: false, error: 'ไม่พบจอนี้' }, 400); return true; }
      for (const x of ids) { cl(x).enabled = !!body.enabled; if (!body.enabled) rt(x).decision = null; }
      save();
      if (body.enabled) setTimeout(() => tick().catch(() => {}), 50);
      sendJSON(view());
      return true;
    }
    if (pathname === '/api/premium/consolidate-now') {
      const cRes = await checkAndRunPremiumConsolidation(loadProfiles(), {
        profileId: body.profileId || null,
        force: true
      });
      if (!cRes.ok) {
        sendJSON(Object.assign(view(), { success: false, error: cRes.error || 'ไม่สามารถเริ่มรวมเงินได้', consolidateResult: cRes }), 400);
        return true;
      }
      sendJSON(Object.assign(view(), { consolidateResult: cRes }));
      return true;
    }
    if (pathname === '/api/premium/consolidate-stop') {
      if (typeof stopPremiumConsolidation === 'function') {
        await stopPremiumConsolidation();
      }
      sendJSON(view());
      return true;
    }
    if (pathname === '/api/premium/force-buy') {
      const id = String(body.profileId || '');
      const p = loadProfiles().find(x => x.id === id);
      if (!p) { sendJSON({ success: false, error: 'ไม่พบจอนี้' }, 400); return true; }
      const fb = await forceBuy(p, body);
      if (!fb.ok) {
        sendJSON(Object.assign(view(), { success: false, error: fb.error, forceResult: fb }), 400);
        return true;
      }
      sendJSON(Object.assign(view(), { forceResult: fb }));
      return true;
    }
    if (pathname === '/api/premium/force-sell') {
      const id = String(body.profileId || '');
      const p = loadProfiles().find(x => x.id === id);
      if (!p) { sendJSON({ success: false, error: 'ไม่พบจอนี้' }, 400); return true; }
      const fsRes = await forceSell(p, body);
      if (!fsRes.ok) {
        sendJSON(Object.assign(view(), { success: false, error: fsRes.error, sellResult: fsRes }), 400);
        return true;
      }
      sendJSON(Object.assign(view(), { sellResult: fsRes }));
      return true;
    }
    if (pathname === '/api/premium/force-sell-all') {
      const fsaRes = await forceSellAll(body);
      if (!fsaRes.ok) {
        sendJSON(Object.assign(view(), { success: false, error: fsaRes.error, sellAllResult: fsaRes }), 400);
        return true;
      }
      sendJSON(Object.assign(view(), { sellAllResult: fsaRes }));
      return true;
    }
    if (pathname === '/api/premium/scan') {
      await scanAllOnline().catch(e => log('scan failed', e.message));
      sendJSON(view());
      return true;
    }
    if (pathname === '/api/premium/refresh') {
      await tick().catch(e => log('tick failed', e.message));
      sendJSON(view());
      return true;
    }
    return false;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => tick().catch(e => log('tick failed', e.message)), T.tickMs);
    if (timer.unref) timer.unref();
    const initTimer = setTimeout(() => { if (timer) tick().catch(e => log('tick failed', e.message)); }, 3000);
    if (initTimer.unref) initTimer.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return {
    handleRoute,
    tick,
    forceBuy,
    forceSell,
    forceSellAll,
    checkAndRunPremiumConsolidation,
    scanAllOnline,
    start,
    stop,
    view,
    _settings: () => settings,
    _clients: () => clients
  };
}

module.exports = { createPremiumService, decide, walkAsks, estimateTokensZenyCost, tokenTarget, sanitizeSettings, effectivePlan, toMs, READ_JS, ACTIONS, DEFAULTS, TIMING };
