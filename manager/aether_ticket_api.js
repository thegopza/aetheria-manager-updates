// manager/aether_ticket_api.js — Auto-Buy Aether Ticket 100M (id: 97021) service & config sync.
//
// Shared contract with bot.source.js (v4.57.9+) and manager/public/aether_ticket_ui.js:
//   - Item: Aether Ticket 100M (itemId: 97021, type: Miscellaneous, rarity: rare, weight: 0, price: 100,000,000 Æ)
//   - Storage key in game: pelican_aether_ticket_cfg
//   - Global defaults: { triggerMillion: 150, keepMillion: 10, autoTrip: true }
//   - Per-profile entry: { enabled: false, triggerMillion: null, keepMillion: null, autoTrip: null, lastSyncedAt: 0, lastBuyTriggeredAt: 0, lastError: '' }
//   - Effective math:
//       triggerZeny = Math.round(eff.triggerMillion * 1e6)
//       rawKeepZeny = Math.round(eff.keepMillion * 1e6)
//       effectiveKeepZeny = Math.min(rawKeepZeny, Math.max(0, triggerZeny - 1e8))
//       qty = zeny >= triggerZeny ? Math.min(9999, Math.floor((zeny - effectiveKeepZeny) / 1e8)) : 0
//
// REST API:
//   GET  /api/aether-ticket
//   POST /api/aether-ticket/settings   { triggerMillion?, keepMillion?, autoTrip? }
//   POST /api/aether-ticket/toggle     { profileId? | profileIds?, enabled?, triggerMillion?, keepMillion?, autoTrip?, onlyOnline? }
//   POST /api/aether-ticket/buy-now    { profileId }

'use strict';

const fs = require('fs');
const path = require('path');

const AETHER_TICKET_ITEM_ID = 97021;
const AETHER_TICKET_UNIT_ZENY = 100000000;
const MAX_LINE_QTY = 9999;

const DEFAULT_CONFIG_FILE = path.join(__dirname, 'data', 'aether_ticket_config.json');

const DEFAULT_SETTINGS = Object.freeze({
  triggerMillion: 150,
  keepMillion: 10,
  autoTrip: true
});

const TICK_MS = 30 * 1000;
const SYNC_RETRY_COOLDOWN_MS = 15 * 1000;
const SYNC_TIMEOUT_MS = 6000;
const BUY_NOW_TIMEOUT_MS = 15000;

const BUSY_FLAGS = [
  '__isConsolidating',
  '__consolidationReceiverMode',
  '__consolidationPending',
  '__isShopping',
  '__isAutoSellingNow',
  '__isManualSelling',
  '__isStoring',
  '__isMarketScanning',
  '__isChangingJob',
  '__isGearRefining',
  '__isWeightScrollBusy',
  '__planMarketBuyInFlight',
  '__isCardBookBusy',
  '__isStoneBookBusy',
  '__isTicketBuying',
  '__towerCarryActive'
];

// ---------------------------------------------------------------- pure helpers (exported for tests)

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function roundMillion(n) {
  return Math.round(n);
}

function sanitizeSettings(raw, fallback = DEFAULT_SETTINGS) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const base = (fallback && typeof fallback === 'object') ? fallback : DEFAULT_SETTINGS;

  let rawTrigger = src.triggerMillion;
  if ((rawTrigger === undefined || rawTrigger === null || rawTrigger === '') && src.triggerZeny !== undefined && src.triggerZeny !== null && src.triggerZeny !== '') {
    const tz = Number(src.triggerZeny);
    if (Number.isFinite(tz) && tz >= AETHER_TICKET_UNIT_ZENY) rawTrigger = tz / 1e6;
  }
  let rawKeep = src.keepMillion;
  if ((rawKeep === undefined || rawKeep === null || rawKeep === '') && src.keepZeny !== undefined && src.keepZeny !== null && src.keepZeny !== '') {
    const kz = Number(src.keepZeny);
    if (Number.isFinite(kz) && kz >= 0) rawKeep = kz / 1e6;
  }

  const triggerMillion = roundMillion(
    rawTrigger === undefined || rawTrigger === null || rawTrigger === ''
      ? clampNumber(base.triggerMillion, 100, 2000, DEFAULT_SETTINGS.triggerMillion)
      : clampNumber(rawTrigger, 100, 2000, clampNumber(base.triggerMillion, 100, 2000, DEFAULT_SETTINGS.triggerMillion))
  );
  const keepMillion = roundMillion(
    rawKeep === undefined || rawKeep === null || rawKeep === ''
      ? clampNumber(base.keepMillion, 0, 1900, DEFAULT_SETTINGS.keepMillion)
      : clampNumber(rawKeep, 0, 1900, clampNumber(base.keepMillion, 0, 1900, DEFAULT_SETTINGS.keepMillion))
  );
  const autoTrip = typeof src.autoTrip === 'boolean'
    ? src.autoTrip
    : (typeof base.autoTrip === 'boolean' ? base.autoTrip : DEFAULT_SETTINGS.autoTrip);

  return { triggerMillion, keepMillion, autoTrip };
}

function sanitizeNullableMillion(val, min, max) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return roundMillion(Math.max(min, Math.min(max, n)));
}

function sanitizeProfileEntry(raw, fallback = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const base = (fallback && typeof fallback === 'object') ? fallback : {};

  const enabled = src.enabled !== undefined
    ? Boolean(src.enabled)
    : Boolean(base.enabled);

  let triggerMillion = base.triggerMillion === undefined ? null : base.triggerMillion;
  if (Object.prototype.hasOwnProperty.call(src, 'triggerMillion')) {
    triggerMillion = sanitizeNullableMillion(src.triggerMillion, 100, 2000);
  } else if (Object.prototype.hasOwnProperty.call(src, 'triggerZeny')) {
    triggerMillion = (src.triggerZeny === null || src.triggerZeny === '')
      ? null
      : sanitizeNullableMillion(Number(src.triggerZeny) / 1e6, 100, 2000);
  } else {
    triggerMillion = sanitizeNullableMillion(triggerMillion, 100, 2000);
  }

  let keepMillion = base.keepMillion === undefined ? null : base.keepMillion;
  if (Object.prototype.hasOwnProperty.call(src, 'keepMillion')) {
    keepMillion = sanitizeNullableMillion(src.keepMillion, 0, 1900);
  } else if (Object.prototype.hasOwnProperty.call(src, 'keepZeny')) {
    keepMillion = (src.keepZeny === null || src.keepZeny === '')
      ? null
      : sanitizeNullableMillion(Number(src.keepZeny) / 1e6, 0, 1900);
  } else {
    keepMillion = sanitizeNullableMillion(keepMillion, 0, 1900);
  }

  let autoTrip = typeof base.autoTrip === 'boolean' ? base.autoTrip : null;
  if (Object.prototype.hasOwnProperty.call(src, 'autoTrip')) {
    if (src.autoTrip === null || src.autoTrip === undefined || src.autoTrip === '') autoTrip = null;
    else autoTrip = Boolean(src.autoTrip);
  }

  const lastSyncedAt = Math.max(0, Number(src.lastSyncedAt ?? base.lastSyncedAt) || 0);
  const lastBuyTriggeredAt = Math.max(0, Number(src.lastBuyTriggeredAt ?? base.lastBuyTriggeredAt) || 0);
  const lastError = String(src.lastError ?? base.lastError ?? '').slice(0, 300);

  return {
    enabled,
    triggerMillion,
    keepMillion,
    autoTrip,
    lastSyncedAt,
    lastBuyTriggeredAt,
    lastError
  };
}

function resolveEffectiveConfig(profileEntry, settings = DEFAULT_SETTINGS) {
  const s = sanitizeSettings(settings);
  const p = sanitizeProfileEntry(profileEntry);
  return {
    enabled: Boolean(p.enabled),
    triggerMillion: p.triggerMillion !== null ? p.triggerMillion : s.triggerMillion,
    keepMillion: p.keepMillion !== null ? p.keepMillion : s.keepMillion,
    autoTrip: p.autoTrip !== null ? p.autoTrip : s.autoTrip
  };
}

function computeAetherTicketBuyPlan(zeny, effCfg) {
  const curZeny = Math.max(0, Math.floor(Number(zeny) || 0));
  const cfg = effCfg && typeof effCfg === 'object' ? effCfg : DEFAULT_SETTINGS;
  const triggerMillion = clampNumber(cfg.triggerMillion, 100, 2000, DEFAULT_SETTINGS.triggerMillion);
  const keepMillion = clampNumber(cfg.keepMillion, 0, 1900, DEFAULT_SETTINGS.keepMillion);
  const triggerZeny = Math.max(AETHER_TICKET_UNIT_ZENY, Math.round(triggerMillion * 1e6));
  const rawKeepZeny = Math.max(0, Math.round(keepMillion * 1e6));
  const effectiveKeepZeny = Math.min(rawKeepZeny, Math.max(0, triggerZeny - AETHER_TICKET_UNIT_ZENY));
  const qty = curZeny >= triggerZeny
    ? Math.min(MAX_LINE_QTY, Math.floor((curZeny - effectiveKeepZeny) / AETHER_TICKET_UNIT_ZENY))
    : 0;
  return {
    shouldBuy: qty >= 1,
    qty,
    triggerZeny,
    effectiveKeepZeny
  };
}

function isJailMap(mapName) {
  const m = String(mapName || '');
  if (!m || /คุกใต้ดิน/i.test(m)) return false;
  return /คุก|เรือนจำ|\bprison\b|\bjail\b/i.test(m);
}

function configsEqual(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return Boolean(a.enabled) === Boolean(b.enabled)
    && Number(a.triggerMillion) === Number(b.triggerMillion)
    && Number(a.keepMillion) === Number(b.keepMillion)
    && Boolean(a.autoTrip) === Boolean(b.autoTrip);
}

function buildSyncClientCode(cfg) {
  const clean = {
    enabled: Boolean(cfg && cfg.enabled),
    triggerMillion: roundMillion(clampNumber(cfg && cfg.triggerMillion, 100, 2000, DEFAULT_SETTINGS.triggerMillion)),
    keepMillion: roundMillion(clampNumber(cfg && cfg.keepMillion, 0, 1900, DEFAULT_SETTINGS.keepMillion)),
    autoTrip: cfg && typeof cfg.autoTrip === 'boolean' ? cfg.autoTrip : DEFAULT_SETTINGS.autoTrip
  };
  const payloadJson = JSON.stringify(clean);
  return `(() => {
  const cfg = ${payloadJson};
  try {
    if (typeof window.setAetherTicketConfig === 'function') {
      const saved = window.setAetherTicketConfig(cfg);
      return { ok: true, via: 'setAetherTicketConfig', config: saved || cfg };
    }
    const serialized = JSON.stringify(cfg);
    window.__aetherTicketConfig = Object.assign({}, cfg);
    try {
      const pid = window.__pmProfileId ? String(window.__pmProfileId).trim() : '';
      const key = pid ? ('pelican_' + pid + '__aether_ticket_cfg') : 'pelican_aether_ticket_cfg';
      localStorage.setItem(key, serialized);
    } catch (_) {}
    return { ok: true, via: 'localStorage', config: cfg };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
})()`;
}

function buildBuyNowCode() {
  return `(async () => {
  try {
    if (typeof window.triggerAetherTicketBuyNow !== 'function') {
      return {
        success: false,
        reason: 'bot_outdated',
        error: 'บอทยังไม่รองรับคำสั่งซื้อ Aether Ticket 100M (กรุณาอัปเดตบอทเป็น v4.57.9+)'
      };
    }
    const res = await window.triggerAetherTicketBuyNow();
    if (res && typeof res === 'object') return res;
    return { success: Boolean(res), result: res };
  } catch (e) {
    return { success: false, reason: 'eval_error', error: (e && e.message) || String(e) };
  }
})()`;
}

// ---------------------------------------------------------------- I/O helpers

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8');
      size += buf.length;
      if (size > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.status = 413;
        try { req.destroy(); } catch (_) {}
        return reject(err);
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (e) {
        e.status = 400;
        reject(e);
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

// ---------------------------------------------------------------- service factory

function createAetherTicketService(options = {}) {
  const {
    loadProfiles = () => [],
    evalProfilePort = async () => ({ success: false, error: 'evalProfilePort missing' }),
    queryProfileState = null,
    isBusy = () => false,
    configFile = DEFAULT_CONFIG_FILE,
    now = () => Date.now(),
    tickMs = TICK_MS
  } = options;

  let store = loadStore();
  let timer = null;
  let tickRunning = false;
  const lastSyncAttemptAt = new Map();

  function loadStore() {
    try {
      if (fs.existsSync(configFile)) {
        const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        const settings = sanitizeSettings(parsed && parsed.settings);
        const profiles = {};
        if (parsed && parsed.profiles && typeof parsed.profiles === 'object') {
          for (const [id, entry] of Object.entries(parsed.profiles)) {
            if (!id) continue;
            profiles[String(id)] = sanitizeProfileEntry(entry);
          }
        }
        return { settings, profiles };
      }
    } catch (_) {}
    return {
      settings: sanitizeSettings(DEFAULT_SETTINGS),
      profiles: {}
    };
  }

  function persist() {
    try {
      writeJsonAtomic(configFile, store);
    } catch (_) {}
  }

  function getOrCreateProfileEntry(profileId) {
    const id = String(profileId || '');
    if (!store.profiles[id]) {
      store.profiles[id] = sanitizeProfileEntry({});
    }
    return store.profiles[id];
  }

  function applyToggleFields(entry, body) {
    if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
      entry.enabled = Boolean(body.enabled);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'triggerMillion')) {
      entry.triggerMillion = sanitizeNullableMillion(body.triggerMillion, 100, 2000);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'keepMillion')) {
      entry.keepMillion = sanitizeNullableMillion(body.keepMillion, 0, 1900);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'autoTrip')) {
      if (body.autoTrip === null || body.autoTrip === undefined || body.autoTrip === '') {
        entry.autoTrip = null;
      } else {
        entry.autoTrip = Boolean(body.autoTrip);
      }
    }
  }

  async function resolveLiveState(p) {
    if (!p || !p.debugPort) {
      return {
        online: false,
        jailed: Boolean(p && (p.jailed || p.inJail || isJailMap(p.map || p.lastMap))),
        zeny: Math.max(0, Math.floor(Number(p && (p.zeny ?? p.lastZeny)) || 0)),
        ticketCount: 0,
        isTicketBuying: false,
        aetherTicketConfig: null,
        characterName: String((p && (p.charName || p.lastCharName)) || ''),
        busy: false
      };
    }
    if (typeof queryProfileState !== 'function') {
      return {
        online: true,
        jailed: Boolean(p.jailed || p.inJail || isJailMap(p.map || p.lastMap)),
        zeny: Math.max(0, Math.floor(Number(p.zeny ?? p.lastZeny) || 0)),
        ticketCount: Math.max(0, Math.floor(Number(p.ticketCount) || 0)),
        isTicketBuying: Boolean(p.isTicketBuying),
        aetherTicketConfig: p.aetherTicketConfig || null,
        characterName: String(p.charName || p.lastCharName || ''),
        busy: false
      };
    }
    let live = null;
    try {
      live = await queryProfileState(p);
    } catch (_) {
      live = null;
    }
    if (!live || typeof live !== 'object') {
      return {
        online: false,
        jailed: Boolean(p.jailed || p.inJail || isJailMap(p.map || p.lastMap)),
        zeny: Math.max(0, Math.floor(Number(p.zeny ?? p.lastZeny) || 0)),
        ticketCount: 0,
        isTicketBuying: false,
        aetherTicketConfig: null,
        characterName: String(p.charName || p.lastCharName || ''),
        busy: false
      };
    }
    const online = live.online !== undefined
      ? Boolean(live.online)
      : (live.screenPhase !== 'offline');
    const jailed = Boolean(
      live.jailed ||
      live.inJail ||
      live.charSelectInJail ||
      isJailMap(live.map) ||
      (live.liveState && (live.liveState.jailed || isJailMap(live.liveState.map)))
    );
    const zenyVal = live.zeny ?? (live.liveState && live.liveState.zeny) ?? p.zeny ?? p.lastZeny ?? 0;
    const ticketVal = live.ticketCount ?? (live.liveState && live.liveState.ticketCount) ?? 0;
    const liveCfg = live.aetherTicketConfig && typeof live.aetherTicketConfig === 'object'
      ? live.aetherTicketConfig
      : null;
    const busy = Boolean(
      live.busy === true ||
      (Array.isArray(live.busy) && live.busy.length > 0) ||
      live.consolidationReceiverMode ||
      live.isTicketBuying
    );
    return {
      online,
      jailed,
      zeny: Math.max(0, Math.floor(Number(zenyVal) || 0)),
      ticketCount: Math.max(0, Math.floor(Number(ticketVal) || 0)),
      isTicketBuying: Boolean(live.isTicketBuying),
      aetherTicketConfig: liveCfg,
      characterName: String(live.charName || live.characterName || p.charName || p.lastCharName || ''),
      busy
    };
  }

  async function syncProfileToClient(profile, opts = {}) {
    if (!profile || !profile.id || !profile.debugPort) {
      return { ok: false, skipped: true, reason: 'offline' };
    }
    const id = String(profile.id);
    const entry = getOrCreateProfileEntry(id);
    const desired = resolveEffectiveConfig(entry, store.settings);
    lastSyncAttemptAt.set(id, now());
    try {
      const code = buildSyncClientCode(desired);
      const res = await evalProfilePort(profile.debugPort, code, SYNC_TIMEOUT_MS);
      const inner = (res && res.success && res.result && typeof res.result === 'object') ? res.result : null;
      if (res && res.success && (!inner || inner.ok !== false)) {
        entry.lastSyncedAt = now();
        entry.lastError = '';
        if (!opts.skipPersist) persist();
        return { ok: true, config: (inner && inner.config) || desired, via: (inner && inner.via) || 'unknown' };
      }
      const errMsg = String((inner && inner.error) || (res && res.error) || 'ซิงค์ค่าไม่สำเร็จ');
      entry.lastError = errMsg.slice(0, 300);
      if (!opts.skipPersist) persist();
      return { ok: false, error: errMsg };
    } catch (e) {
      const errMsg = String((e && e.message) || e || 'ซิงค์ค่าไม่สำเร็จ');
      entry.lastError = errMsg.slice(0, 300);
      if (!opts.skipPersist) persist();
      return { ok: false, error: errMsg };
    }
  }

  async function syncProfiles(profiles, opts = {}) {
    const list = Array.isArray(profiles) ? profiles.filter(p => p && p.id && p.debugPort) : [];
    let syncedCount = 0;
    let dirty = false;
    await Promise.all(list.map(async (p) => {
      if (!opts.force && typeof queryProfileState === 'function') {
        const live = await resolveLiveState(p);
        if (!live.online || live.jailed) return;
      }
      const r = await syncProfileToClient(p, { skipPersist: true });
      dirty = true;
      if (r && r.ok) syncedCount++;
    }));
    if (dirty) persist();
    return syncedCount;
  }

  async function buildState(preloadedLives = null) {
    const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
    const liveMap = preloadedLives || new Map();
    if (!preloadedLives) {
      await Promise.all(profiles.map(async (p) => {
        if (!p || !p.id) return;
        liveMap.set(String(p.id), await resolveLiveState(p));
      }));
    }

    const clients = [];
    let onlineClients = 0;
    let enabledClients = 0;
    let totalTickets = 0;
    let readyClients = 0;

    for (const p of profiles) {
      if (!p || !p.id) continue;
      const pid = String(p.id);
      const entry = sanitizeProfileEntry(store.profiles[pid]);
      const eff = resolveEffectiveConfig(entry, store.settings);
      const live = liveMap.get(pid) || {
        online: false, jailed: false, zeny: 0, ticketCount: 0, isTicketBuying: false, aetherTicketConfig: null, characterName: ''
      };
      const plan = computeAetherTicketBuyPlan(live.zeny, eff);
      const ticketValueZeny = live.ticketCount * AETHER_TICKET_UNIT_ZENY;
      const readyToBuy = Boolean(live.online && !live.jailed && !live.isTicketBuying && entry.enabled && plan.shouldBuy);
      const synced = live.online
        ? (live.aetherTicketConfig ? configsEqual(live.aetherTicketConfig, eff) : entry.lastSyncedAt > 0)
        : false;

      if (live.online) onlineClients++;
      if (entry.enabled) enabledClients++;
      totalTickets += live.ticketCount;
      if (readyToBuy) readyClients++;

      clients.push({
        profileId: pid,
        name: String(p.name || pid),
        characterName: live.characterName || String(p.charName || p.lastCharName || ''),
        account: String(p.username || p.account || ''),
        online: live.online,
        jailed: live.jailed,
        zeny: live.zeny,
        ticketCount: live.ticketCount,
        ticketValueZeny,
        enabled: entry.enabled,
        triggerMillion: entry.triggerMillion,
        keepMillion: entry.keepMillion,
        autoTrip: entry.autoTrip,
        effectiveTriggerMillion: eff.triggerMillion,
        effectiveKeepMillion: eff.keepMillion,
        effectiveAutoTrip: eff.autoTrip,
        effectiveKeepZeny: plan.effectiveKeepZeny,
        triggerZeny: plan.triggerZeny,
        plannedQty: plan.qty,
        readyToBuy,
        isTicketBuying: live.isTicketBuying,
        synced,
        lastSyncedAt: entry.lastSyncedAt,
        lastError: entry.lastError
      });
    }

    return {
      success: true,
      settings: Object.assign({}, store.settings),
      summary: {
        totalClients: clients.length,
        onlineClients,
        enabledClients,
        totalTickets,
        totalTicketValueZeny: totalTickets * AETHER_TICKET_UNIT_ZENY,
        readyClients
      },
      clients
    };
  }

  async function tick() {
    if (tickRunning) return { skipped: true, reason: 'tick_in_flight' };
    if (typeof isBusy === 'function' && isBusy()) {
      return { skipped: true, reason: 'manager_busy' };
    }
    tickRunning = true;
    let syncedCount = 0;
    try {
      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      const curTime = now();
      let dirty = false;
      for (const p of profiles) {
        if (!p || !p.id || !p.debugPort) continue;
        if (typeof isBusy === 'function' && isBusy()) break;
        const pid = String(p.id);
        const lastTry = lastSyncAttemptAt.get(pid) || 0;
        if (curTime - lastTry < SYNC_RETRY_COOLDOWN_MS) continue;
        const live = await resolveLiveState(p);
        if (!live.online || live.jailed || live.busy) continue;
        const entry = getOrCreateProfileEntry(pid);
        const desired = resolveEffectiveConfig(entry, store.settings);
        const needsSync = !entry.lastSyncedAt || (live.aetherTicketConfig && !configsEqual(live.aetherTicketConfig, desired));
        if (!needsSync) continue;
        const r = await syncProfileToClient(p, { skipPersist: true });
        dirty = true;
        if (r && r.ok) syncedCount++;
      }
      if (dirty) persist();
      return { ok: true, syncedCount };
    } finally {
      tickRunning = false;
    }
  }

  async function handleRoute(req, res, pathname, sendJSON) {
    if (pathname !== '/api/aether-ticket' && !pathname.startsWith('/api/aether-ticket/')) {
      return false;
    }

    if (pathname === '/api/aether-ticket' && req.method === 'GET') {
      sendJSON(await buildState());
      return true;
    }

    if (pathname === '/api/aether-ticket/settings' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJSON({ success: false, error: e.message || 'Invalid JSON' }, e.status || 400);
        return true;
      }
      store.settings = sanitizeSettings(body, store.settings);
      persist();
      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      const syncedCount = await syncProfiles(profiles);
      const state = await buildState();
      sendJSON(Object.assign({}, state, { syncedCount }));
      return true;
    }

    if (pathname === '/api/aether-ticket/toggle' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJSON({ success: false, error: e.message || 'Invalid JSON' }, e.status || 400);
        return true;
      }
      const hasList = Array.isArray(body.profileIds);
      const hasSingle = body.profileId !== undefined && body.profileId !== null && String(body.profileId) !== '';
      if (!hasList && !hasSingle) {
        sendJSON({ success: false, error: 'ต้องระบุ profileId หรือ profileIds' }, 400);
        return true;
      }

      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      const onlyOnline = Boolean(body.onlyOnline);
      const affectedIds = new Set();

      if (hasList) {
        for (const id of body.profileIds.map(String).filter(Boolean)) {
          applyToggleFields(getOrCreateProfileEntry(id), body);
          affectedIds.add(id);
        }
      } else if (String(body.profileId) === '*') {
        const liveMap = new Map();
        if (onlyOnline) {
          await Promise.all(profiles.map(async (p) => {
            if (!p || !p.id) return;
            liveMap.set(String(p.id), await resolveLiveState(p));
          }));
        }
        for (const p of profiles) {
          if (!p || !p.id) continue;
          const pid = String(p.id);
          if (onlyOnline) {
            const live = liveMap.get(pid);
            if (!live || !live.online) continue;
          }
          applyToggleFields(getOrCreateProfileEntry(pid), body);
          affectedIds.add(pid);
        }
      } else {
        const pid = String(body.profileId);
        applyToggleFields(getOrCreateProfileEntry(pid), body);
        affectedIds.add(pid);
      }

      persist();
      const targets = profiles.filter(p => p && p.id && affectedIds.has(String(p.id)));
      const syncedCount = await syncProfiles(targets);
      const state = await buildState();
      sendJSON(Object.assign({}, state, { syncedCount }));
      return true;
    }

    if (pathname === '/api/aether-ticket/buy-now' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJSON({ success: false, error: e.message || 'Invalid JSON' }, e.status || 400);
        return true;
      }
      const pid = body && body.profileId ? String(body.profileId) : '';
      if (!pid) {
        sendJSON({ success: false, error: 'ต้องระบุ profileId' }, 400);
        return true;
      }
      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      const target = profiles.find(p => p && String(p.id) === pid);
      if (!target) {
        sendJSON({ success: false, error: 'ไม่พบโปรไฟล์ที่ระบุ' }, 404);
        return true;
      }
      const live = await resolveLiveState(target);
      if (!live.online) {
        sendJSON({ success: false, error: 'จอเกมยังไม่ได้ออนไลน์' }, 400);
        return true;
      }
      if (live.jailed) {
        sendJSON({ success: false, error: 'ตัวละครอยู่ในคุก ไม่สามารถซื้อตั๋วได้' }, 400);
        return true;
      }
      if (live.zeny < AETHER_TICKET_UNIT_ZENY) {
        sendJSON({ success: false, error: 'เงิน Zeny ไม่ถึง 100M Æ สำหรับซื้อ Aether Ticket 100M' }, 400);
        return true;
      }

      const entry = getOrCreateProfileEntry(pid);
      await syncProfileToClient(target, { skipPersist: true });

      let evalRes;
      try {
        evalRes = await evalProfilePort(target.debugPort, buildBuyNowCode(), BUY_NOW_TIMEOUT_MS);
      } catch (e) {
        const errMsg = String((e && e.message) || e || 'ส่งคำสั่งซื้อไม่สำเร็จ');
        entry.lastError = errMsg.slice(0, 300);
        persist();
        sendJSON({ success: false, error: errMsg }, 500);
        return true;
      }

      const inner = (evalRes && evalRes.success && evalRes.result && typeof evalRes.result === 'object')
        ? evalRes.result
        : null;
      const ok = Boolean(evalRes && evalRes.success && inner && inner.success !== false);
      if (ok) {
        entry.lastBuyTriggeredAt = now();
        entry.lastError = '';
      } else {
        entry.lastError = String((inner && inner.error) || (evalRes && evalRes.error) || 'สั่งซื้อตั๋วไม่สำเร็จ').slice(0, 300);
      }
      persist();
      sendJSON({
        success: ok,
        result: inner || (evalRes && evalRes.result) || null,
        error: ok ? undefined : entry.lastError
      }, ok ? 200 : 400);
      return true;
    }

    return false;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, tickMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    handleRoute,
    start,
    stop,
    tick,
    buildState,
    syncProfileToClient
  };
}

module.exports = {
  AETHER_TICKET_ITEM_ID,
  AETHER_TICKET_UNIT_ZENY,
  DEFAULT_SETTINGS,
  BUSY_FLAGS,
  sanitizeSettings,
  sanitizeProfileEntry,
  resolveEffectiveConfig,
  computeAetherTicketBuyPlan,
  isJailMap,
  buildSyncClientCode,
  buildBuyNowCode,
  createAetherTicketService
};
