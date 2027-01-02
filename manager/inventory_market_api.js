// manager/inventory_market_api.js — Bag (inventory) and Market endpoints for the Manager.
//
// Every request becomes a fixed eval snippet run inside the game client. User input only
// ever enters the snippet as JSON-encoded, validated values (never as code).
//
//   GET  /api/profiles/:id/inventory          full bag + weight/zeny/premium
//   POST /api/profiles/:id/inventory-action   { op: use|equip|lock|destroy|sort, slot, itemId, ... }
//   POST /api/profiles/:id/market             { op: search|history|list, ... }

const fs = require('fs');
const path = require('path');

const HALLOWEEN_STORE_PATH = path.join(__dirname, 'data', 'halloween_exchange.json');
const AUTOSELL_STORE_PATH = path.join(__dirname, 'data', 'autosell_configs.json');
const MARKET_GLOBAL_SETTINGS_PATH = path.join(__dirname, 'data', 'market_global_settings.json');
const BROWSER_STORAGE_DIR = path.join(__dirname, '..', 'sessions', '_browser_storage');

function sanitizeGlobalMarketSettings(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const dh = Number(cfg.durationHours);
  const durationHours = [12, 24, 48].includes(dh) ? dh : 24;
  const autoCancelEnabled = Boolean(cfg.autoCancelEnabled);
  const cuh = Number(cfg.cancelUnderHours);
  const cancelUnderHours = Number.isFinite(cuh) && cuh >= 1 && cuh <= 47 ? Math.round(cuh * 10) / 10 : 6;
  const autoCollectAfterCancel = cfg.autoCollectAfterCancel !== false;
  return {
    durationHours,
    autoCancelEnabled,
    cancelUnderHours,
    autoCollectAfterCancel,
    updatedAt: Number(cfg.updatedAt) || Date.now()
  };
}

function loadGlobalMarketSettings() {
  try {
    if (fs.existsSync(MARKET_GLOBAL_SETTINGS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(MARKET_GLOBAL_SETTINGS_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') return sanitizeGlobalMarketSettings(parsed);
    }
  } catch (_) {}
  return sanitizeGlobalMarketSettings({});
}

function saveGlobalMarketSettings(raw) {
  const current = loadGlobalMarketSettings();
  const merged = Object.assign({}, current, raw || {}, { updatedAt: Date.now() });
  const clean = sanitizeGlobalMarketSettings(merged);
  try {
    fs.mkdirSync(path.dirname(MARKET_GLOBAL_SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(MARKET_GLOBAL_SETTINGS_PATH, JSON.stringify(clean, null, 2), 'utf8');
  } catch (_) {}
  return clean;
}

function sanitizeAutoSellConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const globalMkt = loadGlobalMarketSettings();
  const dh = Number(cfg.durationHours);
  const durationHours = [12, 24, 48].includes(dh) ? dh : (globalMkt.durationHours || 24);
  const rawRules = Array.isArray(cfg.rules) ? cfg.rules : [];
  const seen = new Set();
  const rules = [];
  rawRules.forEach((r, idx) => {
    if (!r || typeof r !== 'object') return;
    const itemName = String(r.itemName || '').trim();
    const id = String(r.id || `rule_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`);
    const minQty = Math.max(1, Math.min(99999, parseInt(r.minQty, 10) || 1));
    const sellMode = r.sellMode === 'min' ? 'min' : 'all';
    const maxUnitPrice = Math.max(0, Math.min(1000000000, parseInt(r.maxUnitPrice, 10) || 0));
    const enabled = r.enabled !== false;
    const key = itemName ? itemName.toLowerCase() : `__empty_${id}`;
    if (itemName && seen.has(key)) return;
    if (itemName) seen.add(key);
    rules.push({ id, itemName, minQty, sellMode, maxUnitPrice, enabled });
  });
  return {
    enabled: Boolean(cfg.enabled),
    priceStrategy: String(cfg.priceStrategy || 'median'),
    durationHours,
    checkIntervalSec: Number(cfg.checkIntervalSec) || 25,
    maxActiveListings: Number(cfg.maxActiveListings) || 10,
    rules
  };
}

function loadAllAutoSellStore() {
  try {
    if (fs.existsSync(AUTOSELL_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(AUTOSELL_STORE_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (_) {}
  return {};
}

function loadProfileAutoSellStore(profileId) {
  const pid = String(profileId || '').trim();
  const all = loadAllAutoSellStore();
  const fromAll = (pid && all[pid] && typeof all[pid] === 'object') ? all[pid] : null;
  let fromBs = null;
  try {
    const bsFile = path.join(BROWSER_STORAGE_DIR, `${pid}.json`);
    if (fs.existsSync(bsFile)) {
      const d = JSON.parse(fs.readFileSync(bsFile, 'utf8'));
      const rawStr = d[`pelican_${pid}__auto_market_sell_cfg`] || d.pelican_auto_market_sell_cfg;
      if (rawStr) {
        const parsed = JSON.parse(rawStr);
        if (parsed && typeof parsed === 'object') fromBs = parsed;
      }
    }
  } catch (_) {}

  if (fromAll && Array.isArray(fromAll.rules) && fromAll.rules.length > 0) {
    return sanitizeAutoSellConfig(fromAll);
  }
  if (fromBs && Array.isArray(fromBs.rules) && fromBs.rules.length > 0 && !(fromAll && fromAll.userClearedAt)) {
    return sanitizeAutoSellConfig(fromBs);
  }
  if (fromAll) return sanitizeAutoSellConfig(fromAll);
  if (fromBs) return sanitizeAutoSellConfig(fromBs);
  return sanitizeAutoSellConfig({ enabled: false, priceStrategy: 'median', rules: [] });
}

function saveProfileAutoSellStore(profileId, rawCfg, options = {}) {
  const pid = String(profileId || '').trim();
  const allowEmptyOverwrite = Boolean(options && options.allowEmptyOverwrite);
  const preserveEnabled = !(options && options.preserveEnabled === false);
  const clean = sanitizeAutoSellConfig(rawCfg);
  if (!pid) return clean;

  if (!allowEmptyOverwrite && clean.rules.length === 0) {
    const existing = loadProfileAutoSellStore(pid);
    if (existing && Array.isArray(existing.rules) && existing.rules.length > 0) {
      clean.rules = existing.rules;
      if (preserveEnabled && existing.enabled && !clean.enabled) {
        clean.enabled = true;
      }
    }
  }

  try {
    const all = loadAllAutoSellStore();
    const entry = Object.assign({}, clean, { updatedAt: Date.now() });
    if (allowEmptyOverwrite && clean.rules.length === 0) {
      entry.userClearedAt = Date.now();
    }
    all[pid] = entry;
    fs.mkdirSync(path.dirname(AUTOSELL_STORE_PATH), { recursive: true });
    fs.writeFileSync(AUTOSELL_STORE_PATH, JSON.stringify(all, null, 2), 'utf8');
  } catch (_) {}
  try {
    fs.mkdirSync(BROWSER_STORAGE_DIR, { recursive: true });
    const bsFile = path.join(BROWSER_STORAGE_DIR, `${pid}.json`);
    let d = {};
    if (fs.existsSync(bsFile)) {
      try { d = JSON.parse(fs.readFileSync(bsFile, 'utf8')) || {}; } catch (_) { d = {}; }
    }
    const serialized = JSON.stringify(clean);
    d[`pelican_${pid}__auto_market_sell_cfg`] = serialized;
    d.pelican_auto_market_sell_cfg = serialized;
    fs.writeFileSync(bsFile, JSON.stringify(d, null, 2), 'utf8');
  } catch (_) {}
  return clean;
}

function buildAutoSellReadCode() {
  return `(() => {
    let storedCfg = null;
    try {
      const pid = window.__pmProfileId;
      const raw = (pid && localStorage.getItem('pelican_' + pid + '__auto_market_sell_cfg')) || localStorage.getItem('pelican_auto_market_sell_cfg');
      if (raw) storedCfg = JSON.parse(raw);
    } catch (_) {}
    let hasLiveCfg = Boolean(window.__autoMarketSellConfig && typeof window.__autoMarketSellConfig === 'object');
    if (hasLiveCfg && storedCfg && Array.isArray(storedCfg.rules) && storedCfg.rules.length > 0) {
      if ((!Array.isArray(window.__autoMarketSellConfig.rules) || window.__autoMarketSellConfig.rules.length === 0) && !window.__autoMarketSellConfig.__userClearedAt) {
        window.__autoMarketSellConfig = Object.assign({}, storedCfg, window.__autoMarketSellConfig, {
          enabled: storedCfg.enabled !== undefined ? Boolean(storedCfg.enabled) : Boolean(window.__autoMarketSellConfig.enabled),
          rules: storedCfg.rules
        });
      }
    } else if (!hasLiveCfg && storedCfg && typeof storedCfg === 'object') {
      window.__autoMarketSellConfig = Object.assign({ enabled: false, priceStrategy: 'median', rules: [] }, storedCfg);
      hasLiveCfg = true;
    }
    const cfg = window.__autoMarketSellConfig || storedCfg || { enabled: false, priceStrategy: 'median', rules: [] };
    const rules = Array.isArray(cfg.rules) ? cfg.rules : [];
    const configLoaded = Boolean((hasLiveCfg && (window.__pelicanBotVersion || rules.length > 0)) || (storedCfg && Array.isArray(storedCfg.rules) && storedCfg.rules.length > 0));
    const userClearedAt = Number(cfg.__userClearedAt) || 0;
    if (typeof window.isGearKeptItem === 'function' && !window.__pmSocketGearKeptHooked) {
      const origIsGearKept = window.isGearKeptItem;
      window.isGearKeptItem = function (raw) {
        const res = origIsGearKept.apply(this, arguments);
        if (!res || !raw) return res;
        const item = raw.raw || raw;
        const nm = String(item.name || raw.name || '').trim().toLowerCase();
        const id = Number(item.itemId ?? item.id ?? raw.itemId ?? raw.id);
        const isSocketMat = id === 90889 || id === 91037 || id === 90207 ||
          /auger of spirit|สว่านวิญญาณ|lotus rune drill|สว่านรูนบัวหลวง|socket charm|ยันต์เจาะรู/i.test(nm);
        if (!isSocketMat) return res;
        const asRules = (window.__autoMarketSellConfig && Array.isArray(window.__autoMarketSellConfig.rules)) ? window.__autoMarketSellConfig.rules : [];
        if (nm && asRules.some(r => r && r.enabled !== false && String(r.itemName || '').trim().toLowerCase() === nm)) {
          return false;
        }
        const plan = window.__currentScriptPlan || {};
        const steps = (window.__planScriptEnabled && plan.gearPlan && Array.isArray(plan.gearPlan.steps)) ? plan.gearPlan.steps : [];
        const hasSocketStep = steps.some(x => x && x.kind === 'socket');
        if (!hasSocketStep) return false;
        return res;
      };
      window.__pmSocketGearKeptHooked = true;
    }
    const bagItems = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
    const gearKept = it => typeof window.isGearKeptItem === 'function' && window.isGearKeptItem(it.raw || it);
    const stashOnly = it => typeof window.isStashOnlyItem === 'function' && window.isStashOnlyItem(it.raw || it);
    const iconByName = new Map();
    const bagSummaryMap = new Map();
    for (const it of bagItems) {
      if (!it || !it.name) continue;
      const nm = String(it.name).trim();
      const key = nm.toLowerCase();
      const rawObj = it.raw || it;
      const icon = it.icon || rawObj.icon || '';
      if (icon && !iconByName.has(key)) iconByName.set(key, icon);
      if (!it.bound && !rawObj.bound && !it.locked && !rawObj.locked && !gearKept(it)) {
        const cur = bagSummaryMap.get(key) || { name: nm, itemId: it.itemId || it.id || 0, qty: 0, icon: icon || '' };
        cur.qty += (Number(it.qty) || 1);
        if (!cur.icon && icon) cur.icon = icon;
        bagSummaryMap.set(key, cur);
      }
    }
    const activeCountByNorm = {};
    if (window.__lastMarketMine && Array.isArray(window.__lastMarketMine.active)) {
      for (const a of window.__lastMarketMine.active) {
        if (!a) continue;
        const anm = String((a.item && a.item.name) || a.name || '').trim().toLowerCase();
        if (anm) activeCountByNorm[anm] = (activeCountByNorm[anm] || 0) + 1;
      }
    } else if (window.__myMarketActiveNameCounts && typeof window.__myMarketActiveNameCounts === 'object') {
      Object.assign(activeCountByNorm, window.__myMarketActiveNameCounts);
    }
    const ruleStates = {};
    for (const r of rules) {
      if (!r || !r.id) continue;
      const nm = String(r.itemName || '').trim();
      const norm = nm.toLowerCase();
      let totalCount = 0;
      let rawBagCount = 0;
      let blockedReason = '';
      let sampleItem = null;
      for (const it of bagItems) {
        if (!it || !it.name || String(it.name).trim().toLowerCase() !== norm) continue;
        const q = Number(it.qty) || 1;
        rawBagCount += q;
        const rawObj = it.raw || it;
        const isLocked = Boolean(it.locked || rawObj.locked);
        const isBound = Boolean(it.bound || rawObj.bound);
        const isStash = Boolean(stashOnly(it));
        const isGear = Boolean(gearKept(it));
        if (!isLocked && !isBound && !isGear && !isStash) {
          totalCount += q;
          if (!sampleItem) sampleItem = it;
        } else if (!blockedReason) {
          if (isLocked) blockedReason = 'locked';
          else if (isBound) blockedReason = 'bound';
          else if (isStash) blockedReason = 'stash';
          else if (isGear) blockedReason = 'gear';
        }
      }
      const threshold = Math.max(1, Number(r.minQty) || 1);
      const gdReserve = (typeof window.getGuildDonationReserveQty === 'function') ? (Number(window.getGuildDonationReserveQty(sampleItem || nm)) || 0) : 0;
      const gearReserve = (typeof window.getGearOreReserveQty === 'function') ? (Number(window.getGearOreReserveQty(sampleItem || nm)) || 0) : 0;
      const reserveQty = Math.max(gdReserve, gearReserve);
      const sellableQty = Math.max(0, totalCount - reserveQty);
      const effectiveThreshold = reserveQty > 0
        ? ((r.sellMode === 'min' || threshold <= reserveQty) ? (reserveQty + threshold) : threshold)
        : threshold;
      const activeListedCount = Number(activeCountByNorm[norm]) || 0;
      const ready = Boolean(nm && totalCount >= effectiveThreshold && sellableQty > 0 && !(r.sellMode === 'min' && activeListedCount >= 1));
      ruleStates[r.id] = {
        bagQty: totalCount,
        rawBagQty: rawBagCount,
        blockedReason: totalCount > 0 ? '' : blockedReason,
        reserveQty,
        sellableQty,
        effectiveThreshold,
        activeListedCount,
        ready,
        icon: iconByName.get(norm) || ''
      };
    }
    const activeCount = Number(window.__myMarketActiveCount) || 0;
    const maxListings = (typeof window.getEffectiveMarketMaxListings === 'function') ? Number(window.getEffectiveMarketMaxListings()) : (Number(cfg.maxActiveListings) || 8);
    const globalHours = Number(window.__pmMarketGlobalSettings && window.__pmMarketGlobalSettings.durationHours);
    const cfgHours = Number(cfg.durationHours);
    const durationHours = [12, 24, 48].includes(globalHours) ? globalHours : ([12, 24, 48].includes(cfgHours) ? cfgHours : 24);
    return {
      success: true,
      configLoaded,
      userClearedAt,
      config: {
        enabled: Boolean(cfg.enabled),
        priceStrategy: cfg.priceStrategy || 'median',
        durationHours,
        checkIntervalSec: Number(cfg.checkIntervalSec) || 25,
        maxActiveListings: Number(cfg.maxActiveListings) || 10,
        rules: rules.map(r => ({
          id: String(r.id || ''),
          itemName: String(r.itemName || '').trim(),
          minQty: Math.max(1, Number(r.minQty) || 1),
          sellMode: r.sellMode === 'min' ? 'min' : 'all',
          maxUnitPrice: Math.max(0, Math.min(1000000000, parseInt(r.maxUnitPrice, 10) || 0)),
          enabled: r.enabled !== false
        }))
      },
      ruleStates,
      activeCount,
      maxListings,
      isBotRunning: Boolean(window.__isBotRunning),
      bagItemsSummary: Array.from(bagSummaryMap.values()).sort((a, b) => b.qty - a.qty)
    };
  })()`;
}

function buildAutoSellSaveCode(cleanCfg, options = {}) {
  const globalSettings = loadGlobalMarketSettings();
  const allowEmptyOverwrite = Boolean(options && options.allowEmptyOverwrite);
  return `(() => {
    ${buildMarketGlobalRuntimeSnippet(globalSettings)};
    const next = ${JSON.stringify(cleanCfg)};
    const allowEmpty = ${JSON.stringify(allowEmptyOverwrite)};
    if ([12, 24, 48].includes(Number(window.__pmMarketGlobalSettings && window.__pmMarketGlobalSettings.durationHours))) {
      next.durationHours = Number(window.__pmMarketGlobalSettings.durationHours);
    }
    const cur = (window.__autoMarketSellConfig && typeof window.__autoMarketSellConfig === 'object') ? window.__autoMarketSellConfig : {};
    if (!allowEmpty && (!Array.isArray(next.rules) || next.rules.length === 0) && Array.isArray(cur.rules) && cur.rules.length > 0) {
      next.rules = cur.rules;
    }
    if (allowEmpty && (!Array.isArray(next.rules) || next.rules.length === 0)) {
      next.__userClearedAt = Date.now();
    } else {
      delete next.__userClearedAt;
    }
    window.__autoMarketSellConfig = Object.assign({}, cur, next);
    if (allowEmpty && (!Array.isArray(next.rules) || next.rules.length === 0)) {
      window.__autoMarketSellConfig.__userClearedAt = next.__userClearedAt;
    } else {
      delete window.__autoMarketSellConfig.__userClearedAt;
    }
    try { localStorage.setItem('pelican_auto_market_sell_cfg', JSON.stringify(window.__autoMarketSellConfig)); } catch (e) {}
    const en = Boolean(window.__autoMarketSellConfig.enabled);
    const t1 = document.getElementById('p-autosell-toggle');
    if (t1) t1.checked = en;
    const t2 = document.getElementById('p-autosell-toggle-hud');
    if (t2) t2.checked = en;
    const durSel1 = document.getElementById('p-autosell-duration-select');
    if (durSel1 && window.__autoMarketSellConfig.durationHours) durSel1.value = String(window.__autoMarketSellConfig.durationHours);
    const durSel2 = document.getElementById('p-autosell-duration-select-hud');
    if (durSel2 && window.__autoMarketSellConfig.durationHours) durSel2.value = String(window.__autoMarketSellConfig.durationHours);
    const badge = document.getElementById('p-subtab-autosell-count');
    if (badge && Array.isArray(window.__autoMarketSellConfig.rules)) badge.innerText = String(window.__autoMarketSellConfig.rules.length);
    if (typeof window.renderAutoSellHudRulesHtml === 'function') {
      const hudBox = document.getElementById('p-autosell-hud-rules-container');
      if (hudBox) hudBox.innerHTML = window.renderAutoSellHudRulesHtml();
    }
    if (typeof window.renderAutoSellRulesHtml === 'function') {
      const modBox = document.getElementById('p-autosell-rules-container');
      if (modBox) modBox.innerHTML = window.renderAutoSellRulesHtml();
    }
    return (${buildAutoSellReadCode()});
  })()`;
}

function loadGlobalHalloweenStore() {
  try {
    if (fs.existsSync(HALLOWEEN_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(HALLOWEEN_STORE_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          enabled: parsed.enabled === true,
          autoOpenKrathongBox: parsed.autoOpenKrathongBox === true,
          rules: (parsed.rules && typeof parsed.rules === 'object') ? parsed.rules : {}
        };
      }
    }
  } catch (_) {}
  return { enabled: false, autoOpenKrathongBox: false, rules: {} };
}

function saveGlobalHalloweenStore(cfg) {
  const prev = loadGlobalHalloweenStore();
  const cleanRules = {};
  const rawRules = (cfg && cfg.rules && typeof cfg.rules === 'object') ? cfg.rules : (prev.rules || {});
  WITCH_HAZEL_ITEMS.forEach(it => {
    const k = String(it.itemId);
    const r = rawRules[k];
    if (r && typeof r === 'object') {
      cleanRules[k] = {
        enabled: !!r.enabled,
        minQty: Math.max(1, Math.min(9999, parseInt(r.minQty, 10) || 1)),
        autoUse: it.type === 'Consumable' ? !!r.autoUse : false
      };
    }
  });
  const out = {
    enabled: cfg && cfg.enabled !== undefined ? !!cfg.enabled : Boolean(prev.enabled),
    autoOpenKrathongBox: cfg && cfg.autoOpenKrathongBox !== undefined ? !!cfg.autoOpenKrathongBox : Boolean(prev.autoOpenKrathongBox),
    rules: cleanRules,
    updatedAt: Date.now()
  };
  try {
    fs.mkdirSync(path.dirname(HALLOWEEN_STORE_PATH), { recursive: true });
    fs.writeFileSync(HALLOWEEN_STORE_PATH, JSON.stringify(out, null, 2), 'utf8');
  } catch (_) {}
  return out;
}

const ROOM_JS = `((typeof window.getGameRoom === 'function') ? window.getGameRoom() : window.__gameRoom)`;

// Resolve the icon from the game's manifest (by itemId, then name key) as an absolute URL.
const ICON_JS = `((raw, name) => {
  const base = 'https://www.aetheria-online.in.th/art/icons/';
  const m = window.__itemIconManifest;
  const id = raw && (raw.itemId ?? raw.id);
  if (m && m.items && id !== undefined && m.items[id]) return base + m.items[id];
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (m && m.itemKeys && m.itemKeys[slug]) return base + m.itemKeys[slug];
  return slug ? base + 'items/' + slug + '.webp' : null;
})`;

// Find the bag item at `slot` and make sure it is still the item the user clicked.
// Guards against the bag shifting (sort, pickups) between render and click.
const FIND_ITEM_JS = `((slot, itemId) => {
  const bag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
  const b = bag.find(x => Number(x.slot) === Number(slot));
  if (!b) return { error: 'ไม่พบไอเทมในช่องกระเป๋านี้แล้ว (กระเป๋าอาจถูกจัดเรียงใหม่)' };
  const raw = b.raw || {};
  const realId = raw.itemId ?? b.id;
  if (itemId !== null && itemId !== undefined && Number(realId) !== Number(itemId)) {
    return { error: 'ไอเทมในช่องนี้เปลี่ยนไปแล้ว กรุณารีเฟรชกระเป๋าแล้วลองใหม่' };
  }
  return { b, raw };
})`;

const MARKET_DURATIONS = [12, 24, 48];
const HISTORY_RANGES = ['24h', '7d', '30d'];

function toInt(v, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve(null); }
    });
  });
}

function buildInventoryCode() {
  return `(() => {
    const room = ${ROOM_JS};
    const inv = window.__latestInventory || {};
    const bag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
    const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
    const icon = ${ICON_JS};
    const premium = Array.isArray(ch.buffs) && ch.buffs.some(b => b && b.skillId === 'ui:token');
    return {
      success: true,
      connected: !!(room && room.connection && room.connection.isOpen),
      slots: inv.slots || 100,
      weight: inv.weight ?? null,
      weightLimit: inv.weightLimit ?? null,
      zeny: (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : null),
      premium,
      baseLevel: ch.baseLevel ?? null,
      classId: ch.classId ?? null,
      items: bag.map(b => {
        const r = b.raw || {};
        return {
          slot: b.slot, itemId: r.itemId ?? b.id, name: r.name || b.name, qty: b.qty,
          refine: b.refine || r.refine || 0, type: r.type || null, equipType: r.equipType || null,
          weaponType: r.weaponType || null, weight: r.weight ?? null, sellPrice: r.sellPrice ?? null,
          levelReq: r.levelReq || 0, jobs: r.jobs || null, rarity: r.rarity || 'common', slots: r.slots || 0,
          cards: r.cards || [], attributes: r.attributes || [], affixes: r.affixes || [], effects: r.effects || [],
          maxStack: r.maxStack ?? null, usable: !!r.usable, destroyable: r.destroyable !== false,
          locked: !!r.locked, bound: !!r.bound, icon: icon(r, r.name || b.name)
        };
      })
    };
  })()`;
}

function buildInventoryActionCode(p) {
  const op = p.op;
  const slot = toInt(p.slot, 0, 999);
  const itemId = p.itemId === undefined || p.itemId === null ? null : Number(p.itemId);
  if (op === 'sort') {
    return { code: `(() => { const room = ${ROOM_JS}; if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' }; room.send('inv_sort', {}); return { success: true }; })()` };
  }
  if (slot === null) return { error: 'ช่องกระเป๋าไม่ถูกต้อง' };

  let send;
  if (op === 'use') send = `room.send('inv_use', { slot: ${slot} })`;
  else if (op === 'equip') send = `room.send('equip', { slot: ${slot} })`;
  else if (op === 'lock') send = `room.send('inv_lock', { slot: ${slot}, locked: ${p.locked ? 'true' : 'false'} })`;
  else if (op === 'destroy') {
    const qty = toInt(p.qty, 1, 100000);
    if (qty === null) return { error: 'จำนวนไม่ถูกต้อง' };
    send = `(() => { if (found.raw.locked) throw new Error('ไอเทมถูกล็อคอยู่ ปลดล็อคก่อนทิ้ง'); if (${qty} > Number(found.b.qty)) throw new Error('จำนวนเกินที่มีในกระเป๋า'); room.send('inv_destroy', { slot: ${slot}, qty: ${qty} }); })()`;
  } else return { error: 'ไม่รู้จักคำสั่ง ' + op };

  return {
    code: `(() => {
      const room = ${ROOM_JS};
      if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
      const found = (${FIND_ITEM_JS})(${slot}, ${JSON.stringify(itemId)});
      if (found.error) return { success: false, error: found.error };
      try { ${send}; } catch (e) { return { success: false, error: e.message }; }
      return { success: true };
    })()`
  };
}

// Await one reply of `type` after running `send`. Manager-initiated market searches pause the
// bot's sniper/auto-buy so a price lookup can never trigger an automatic purchase.
const AWAIT_REPLY_JS = `((room, type, send, ms) => new Promise(resolve => {
  let unsub;
  const t = setTimeout(() => { if (unsub) unsub(); resolve(null); }, ms);
  unsub = room.onMessage(type, msg => { clearTimeout(t); if (unsub) unsub(); resolve(msg); });
  send();
}))`;

function buildMarketCode(p) {
  if (p.op === 'search') {
    const q = String(p.q || '').slice(0, 60).trim();
    if (!q) return { error: 'ต้องระบุชื่อไอเทม' };
    const pages = toInt(p.pages ?? 3, 1, 6);
    const affix = p.affix ? String(p.affix).replace(/[^A-Z_]/g, '').slice(0, 40) : null;
    const affixMin = p.affix ? toInt(p.affixMin ?? 0, 0, 100000) : null;
    const filters = { q, sort: 'price_asc' };
    if (affix) { filters.affix = affix; if (affixMin) filters.affixMin = affixMin; }
    return {
      timeout: 4000 + pages * 2500,
      code: `(async () => {
        const room = ${ROOM_JS};
        if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
        const awaitReply = ${AWAIT_REPLY_JS};
        const cfg = window.__marketFilterConfig || {};
        const shared = typeof window.pauseSniper === 'function';
        const saved = { autoBuy: cfg.autoBuy, sniperAlert: cfg.sniperAlert };
        if (shared) window.pauseSniper(); else { cfg.autoBuy = false; cfg.sniperAlert = false; }
        const listings = []; let total = 0;
        try {
          for (let page = 0; page < ${pages}; page++) {
            if (page > 0) await new Promise(r => setTimeout(r, 350));
            const res = await awaitReply(room, 'market_results', () => room.send('market', { op: 'search', filters: Object.assign(${JSON.stringify(filters)}, { page }) }), 3000);
            if (!res || !Array.isArray(res.listings)) break;
            total = res.total || 0;
            listings.push(...res.listings);
            if (listings.length >= total || res.listings.length < (res.pageSize || 20)) break;
          }
        } finally {
          if (shared) window.resumeSniper(); else setTimeout(() => { cfg.autoBuy = saved.autoBuy; cfg.sniperAlert = saved.sniperAlert; }, 400);
        }
        const icon = ${ICON_JS};
        listings.forEach(l => {
          if (l && l.item && !l.item.icon) l.item.icon = icon(l.item, l.item.name);
        });
        return { success: true, total, listings };
      })()`
    };
  }

  if (p.op === 'mine' || p.op === 'collect' || p.op === 'collect_all' || p.op === 'cancel') {
    let actionJs = `room.send('market', { op: 'mine' });`;
    let targetCancelId = 0;
    let targetCollectId = 0;
    if (p.op === 'collect') {
      const deliveryId = toInt(p.deliveryId ?? p.id, 1, 2000000000);
      if (deliveryId === null) return { error: 'deliveryId ไม่ถูกต้อง' };
      targetCollectId = deliveryId;
      actionJs = `room.send('market', { op: 'collect', deliveryId: ${deliveryId} });`;
    } else if (p.op === 'collect_all') {
      actionJs = `room.send('market', { op: 'collect_all' });`;
    } else if (p.op === 'cancel') {
      const listingId = toInt(p.listingId ?? p.id, 1, 2000000000);
      if (listingId === null) return { error: 'listingId ไม่ถูกต้อง' };
      targetCancelId = listingId;
      actionJs = `room.send('market', { op: 'cancel', listingId: ${listingId} });`;
    }
    return {
      timeout: 8000,
      code: `(async () => {
        const room = ${ROOM_JS};
        if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
        const awaitReply = ${AWAIT_REPLY_JS};
        const icon = ${ICON_JS};
        let mine = null;
        if (${JSON.stringify(p.op)} === 'mine') {
          mine = await awaitReply(room, 'market_mine', () => { ${actionJs} }, 4500);
        } else {
          if (${targetCancelId} > 0) {
            if (!(window.__pmSeenCancelledClosedIds instanceof Set)) window.__pmSeenCancelledClosedIds = new Set();
            window.__pmSeenCancelledClosedIds.add(${targetCancelId});
            if (Array.isArray(window.__pmAutoRelistAfterCancel)) {
              window.__pmAutoRelistAfterCancel = window.__pmAutoRelistAfterCancel.filter(x => Number(x && x.listingId) !== ${targetCancelId});
            }
            if (window.__lastMarketMine && Array.isArray(window.__lastMarketMine.active)) {
              const prevEntry = window.__lastMarketMine.active.find(e => Number(e && (e.listingId ?? e.id)) === ${targetCancelId});
              const prevName = String((prevEntry && prevEntry.item && prevEntry.item.name) || (prevEntry && prevEntry.name) || '').trim().toLowerCase();
              if (prevName) {
                if (!window.__autoSellRuleBackoffUntil) window.__autoSellRuleBackoffUntil = {};
                window.__autoSellRuleBackoffUntil[prevName] = Date.now() + 30 * 60 * 1000;
                if (Array.isArray(window.__pmAutoRelistAfterCancel)) {
                  window.__pmAutoRelistAfterCancel = window.__pmAutoRelistAfterCancel.filter(x => String(x && x.normName || '').toLowerCase() !== prevName);
                }
              }
            }
            if (typeof window.__pmSaveAutoRelistState === 'function') {
              try { window.__pmSaveAutoRelistState(); } catch (_) {}
            }
          }
          try { ${actionJs} } catch (_) {}
          await new Promise(r => setTimeout(r, 420));
          mine = await awaitReply(room, 'market_mine', () => {
            try { room.send('market', { op: 'mine' }); } catch (_) {}
          }, 4000);
          if (${targetCancelId} > 0 && mine && Array.isArray(mine.active) && mine.active.some(e => Number(e && (e.listingId ?? e.id)) === ${targetCancelId})) {
            await new Promise(r => setTimeout(r, 450));
            const retryMine = await awaitReply(room, 'market_mine', () => {
              try { room.send('market', { op: 'mine' }); } catch (_) {}
            }, 3500);
            if (retryMine) mine = retryMine;
          }
          if (${targetCollectId} > 0 && mine && Array.isArray(mine.deliveries) && mine.deliveries.some(e => Number(e && (e.deliveryId ?? e.id)) === ${targetCollectId})) {
            await new Promise(r => setTimeout(r, 400));
            const retryMine = await awaitReply(room, 'market_mine', () => {
              try { room.send('market', { op: 'mine' }); } catch (_) {}
            }, 3500);
            if (retryMine) mine = retryMine;
          }
          if (!mine) {
            mine = await awaitReply(room, 'market_mine', () => {
              try { room.send('market', { op: 'mine' }); } catch (_) {}
            }, 3500);
          }
        }
        if (!mine) return { success: false, error: 'เซิร์ฟเวอร์ตลาดไม่ตอบกลับ (ลองใหม่อีกครั้ง)' };
        const enrich = list => (Array.isArray(list) ? list : []).map(entry => {
          if (entry && entry.item) {
            entry.item.icon = entry.item.icon || icon(entry.item, entry.item.name);
          }
          if (entry && entry.id === undefined) {
            if (entry.listingId !== undefined) entry.id = entry.listingId;
            else if (entry.deliveryId !== undefined) entry.id = entry.deliveryId;
          }
          return entry;
        });
        const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
        const premium = Array.isArray(ch.buffs) && ch.buffs.some(b => b && b.skillId === 'ui:token');
        const zeny = (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : 0);
        let active = enrich(mine.active);
        const closed = enrich(mine.closed);
        let deliveries = enrich(mine.deliveries);
        if (${targetCancelId} > 0) {
          active = active.filter(e => Number(e && (e.listingId ?? e.id)) !== ${targetCancelId});
        }
        if (${targetCollectId} > 0) {
          deliveries = deliveries.filter(e => Number(e && (e.deliveryId ?? e.id)) !== ${targetCollectId} || Boolean(e && e.held));
        }
        window.__lastMarketMine = { active, closed, deliveries };
        window.__myMarketActiveCount = active.length;
        const activeLimit = premium ? 20 : 5;
        return {
          success: true,
          zeny,
          premium,
          maxListings: activeLimit,
          activeLimit,
          active,
          closed,
          deliveries,
          mine: {
            active,
            closed,
            deliveries
          }
        };
      })()`
    };
  }

  if (p.op === 'buy') {
    const listingId = toInt(p.listingId, 1, 2000000000);
    const price = toInt(p.price, 1, 2000000000);
    if (listingId === null || price === null) return { error: 'ข้อมูลการซื้อไม่ถูกต้อง' };
    return {
      timeout: 6500,
      code: `(async () => {
        const room = ${ROOM_JS};
        if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
        const awaitReply = ${AWAIT_REPLY_JS};
        const zenyBefore = (typeof window.__currentZeny === 'number') ? window.__currentZeny : 0;
        if (zenyBefore > 0 && zenyBefore < ${price}) {
          return { success: false, error: 'เงิน Zeny ในตัวไม่พอซื้อรายการนี้' };
        }
        await awaitReply(room, 'market_done', () => room.send('market', { op: 'buy', listingId: ${listingId}, price: ${price} }), 4000);
        await new Promise(r => setTimeout(r, 300));
        const zenyAfter = (typeof window.__currentZeny === 'number') ? window.__currentZeny : zenyBefore;
        return { success: true, zenyBefore, zenyAfter };
      })()`
    };
  }

  if (p.op === 'trades') {
    return {
      timeout: 6500,
      code: `(async () => {
        const room = ${ROOM_JS};
        if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
        const awaitReply = ${AWAIT_REPLY_JS};
        const icon = ${ICON_JS};
        const res = await awaitReply(room, 'market_trades', () => room.send('market', { op: 'trades' }), 4500);
        if (!res) return { success: false, error: 'โหลดประวัติการซื้อขายไม่สำเร็จ' };
        const trades = (Array.isArray(res.trades) ? res.trades : []).map(t => {
          if (t && t.item) t.item.icon = t.item.icon || icon(t.item, t.item.name);
          return t;
        });
        return { success: true, trades };
      })()`
    };
  }

  if (p.op === 'history') {
    const itemId = toInt(p.itemId, 1, 10000000);
    const refine = toInt(p.refine ?? 0, 0, 30);
    const range = HISTORY_RANGES.includes(p.range) ? p.range : '7d';
    if (itemId === null || refine === null) return { error: 'itemId ไม่ถูกต้อง' };
    return {
      timeout: 7000,
      code: `(async () => {
        const room = ${ROOM_JS};
        if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
        const awaitReply = ${AWAIT_REPLY_JS};
        const msg = await awaitReply(room, 'market_history', () => room.send('market', { op: 'history', itemId: ${itemId}, refine: ${refine}, range: '${range}' }), 5000);
        if (!msg) return { success: false, error: 'เซิร์ฟเวอร์ไม่ตอบกลับ (ลองใหม่อีกครั้ง)' };
        return { success: true, history: msg };
      })()`
    };
  }

  if (p.op === 'list') {
    const slot = toInt(p.slot, 0, 999);
    const itemId = toInt(p.itemId, 1, 10000000);
    const qty = toInt(p.qty, 1, 100000);
    const price = toInt(p.price, 1, 2000000000);
    const hours = MARKET_DURATIONS.includes(Number(p.hours)) ? Number(p.hours) : null;
    if (slot === null || itemId === null || qty === null || price === null || hours === null) {
      return { error: 'ข้อมูลการลงขายไม่ครบหรือไม่ถูกต้อง' };
    }
    return {
      timeout: 6000,
      code: `(async () => {
        const room = ${ROOM_JS};
        if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
        const found = (${FIND_ITEM_JS})(${slot}, ${itemId});
        if (found.error) return { success: false, error: found.error };
        if (found.raw && found.raw.bound) return { success: false, error: 'ไอเทมนี้ผูกบัญชี ลงขายในตลาดไม่ได้' };
        if (found.raw.locked) return { success: false, error: 'ไอเทมถูกล็อคอยู่ ปลดล็อคก่อนลงขาย' };
        const before = Number(found.b.qty) || 0;
        if (${qty} > before) return { success: false, error: 'จำนวนเกินที่มีในกระเป๋า' };
        window.__pmExplicitHoursOnce = true;
        try {
          room.send('market', { op: 'list', slot: ${slot}, qty: ${qty}, price: ${price}, hours: ${hours} });
        } finally {
          window.__pmExplicitHoursOnce = false;
        }
        // Confirm by watching the bag: the listed quantity leaves the slot when the server accepts it.
        for (let i = 0; i < 12; i++) {
          await new Promise(r => setTimeout(r, 250));
          const bag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
          const now = bag.find(x => Number(x.slot) === ${slot} && Number((x.raw && x.raw.itemId) ?? x.id) === ${itemId});
          const left = now ? Number(now.qty) || 0 : 0;
          if (left <= before - ${qty}) return { success: true, confirmed: true };
        }
        return { success: true, confirmed: false };
      })()`
    };
  }

  return { error: 'ไม่รู้จักคำสั่งตลาด ' + p.op };
}

// ==========================================================================
// LOY KRATHONG EVENT EXCHANGE (NPC Nang Noppamas, npcId: 243, shopId: 951)
// ==========================================================================
const CANDY_ICON = 'https://www.aetheria-online.in.th/art/icons/items/lotus-candle.webp';
const PUMPKIN_ICON = 'https://www.aetheria-online.in.th/art/icons/items/krathong-box.webp';

const WITCH_HAZEL_ITEMS = [
  {
    itemId: 91036, name: 'Loy Krathong Festival Box', type: 'Consumable', rarity: 'epic', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/loykrathong-festival-box.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 30, qty: 30, icon: CANDY_ICON }],
    limit: { max: 10, perAccount: true, reset: 'Daily' },
    desc: 'กล่องเทศกาลลอยกระทง (สุ่มของรางวัลกิจกรรม)'
  },
  {
    itemId: 90991, name: 'Krathong', type: 'Consumable', rarity: 'rare', price: 2000, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/krathong.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 1, qty: 1, icon: CANDY_ICON }],
    limit: { max: 1, perAccount: true, reset: 'Daily' },
    desc: 'กระทงอธิษฐาน (นำไปลอยที่สระกลางเมืองรับพรแสงจันทร์)'
  },
  {
    itemId: 90340, name: 'Enchant Rune', type: 'Enchantment', rarity: 'rare', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/greater-enchant-rune.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 6, qty: 6, icon: CANDY_ICON }],
    limit: { max: 100, perAccount: true, reset: 'Weekly' },
    desc: 'รูนสุ่มออปชั่นอุปกรณ์'
  },
  {
    itemId: 90341, name: 'Accessory Enchant Rune', type: 'Enchantment', rarity: 'epic', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/accessory-enchant-rune.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 20, qty: 20, icon: CANDY_ICON }],
    limit: { max: 10, perAccount: true, reset: 'Weekly' },
    desc: 'รูนสุ่มออปชั่นเครื่องประดับ'
  },
  {
    itemId: 90889, name: 'Socket Charm', type: 'Enchantment', rarity: 'legendary', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/socket-charm.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 800, qty: 800, icon: CANDY_ICON }],
    limit: { max: 2, perAccount: true, reset: 'Weekly' },
    desc: 'เครื่องรางเจาะรูอุปกรณ์ (เพิ่มโอกาสสำเร็จ +5%)'
  },
  {
    itemId: 91037, name: 'Lotus Rune Drill', type: 'Enchantment', rarity: 'legendary', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/lotus-rune-drill.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 1500, qty: 1500, icon: CANDY_ICON }],
    limit: { max: 3, perAccount: true, reset: 'Weekly' },
    desc: 'สว่านรูนดอกบัว (เจาะช่องศิลารูน)'
  },
  {
    itemId: 90206, name: 'Enriched Elunium', type: 'Enchantment', rarity: 'epic', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/enriched-elunium.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 50, qty: 50, icon: CANDY_ICON }],
    limit: { max: 5, perAccount: true, reset: 'None' },
    desc: 'แร่อีลูเนียมบริสุทธิ์ เพิ่มโอกาสตีบวกชุดเกราะ'
  },
  {
    itemId: 90203, name: 'Oridecon', type: 'Enchantment', rarity: 'uncommon', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/oridecon.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 5, qty: 5, icon: CANDY_ICON }],
    limit: { max: 500, perAccount: true, reset: 'Weekly' },
    desc: 'แร่ตีบวกอาวุธ'
  },
  {
    itemId: 90205, name: 'Elunium', type: 'Enchantment', rarity: 'uncommon', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/elunium.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 5, qty: 5, icon: CANDY_ICON }],
    limit: { max: 500, perAccount: true, reset: 'Weekly' },
    desc: 'แร่ตีบวกชุดเกราะ'
  },
  {
    itemId: 90351, name: 'Fury Potion', type: 'Consumable', rarity: 'rare', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/fury-potion.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 3, qty: 3, icon: CANDY_ICON }],
    limit: { max: 5, perAccount: true, reset: 'Daily' },
    desc: 'ยาเพิ่มพลังโจมตีกายภาพ (ATK +25, Melee DMG +5%)'
  },
  {
    itemId: 90352, name: 'Arcane Potion', type: 'Consumable', rarity: 'rare', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/arcane-potion.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 3, qty: 3, icon: CANDY_ICON }],
    limit: { max: 5, perAccount: true, reset: 'Daily' },
    desc: 'ยาเพิ่มพลังโจมตีเวท (MATK +25, Magic DMG +5%)'
  },
  {
    itemId: 90353, name: 'Keen Eye Potion', type: 'Consumable', rarity: 'rare', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/keen-eye-potion.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 3, qty: 3, icon: CANDY_ICON }],
    limit: { max: 5, perAccount: true, reset: 'Daily' },
    desc: 'ยาเพิ่มความแม่นยำและระยะไกล (HIT +20, Ranged DMG +5%)'
  },
  {
    itemId: 90393, name: 'Sky Lantern', type: 'Equipment', equipType: 'CostumeCompanion', rarity: 'epic', price: 0, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/sky-lantern.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 2000, qty: 2000, icon: CANDY_ICON }],
    limit: { max: 1, perAccount: true, reset: 'None' },
    desc: 'คอสตูมโคมลอยคู่ใจเทศกาลลอยกระทง'
  },
  {
    itemId: 90392, name: 'Krathong Hat', type: 'Equipment', equipType: 'Helmet', rarity: 'epic', price: 5000000, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/krathong-hat.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 5000, qty: 5000, icon: CANDY_ICON }],
    limit: { max: 1, perAccount: true, reset: 'None' },
    desc: 'หมวกกระทงเทศกาลลอยกระทง'
  },
  {
    itemId: 90994, name: 'Moonlit Trinity Crest', type: 'Equipment', equipType: 'HeadMid', rarity: 'epic', price: 5000000, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/trinity-crest.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 5000, qty: 5000, icon: CANDY_ICON }],
    limit: { max: 1, perAccount: true, reset: 'None' },
    desc: 'หน้ากากมหากาพย์แสงจันทร์ (Moonlit Trinity Crest)'
  },
  {
    itemId: 91008, name: 'Moonlit Executioner Mask', type: 'Equipment', equipType: 'HeadMid', rarity: 'epic', price: 5000000, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/executioner-mask.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 5000, qty: 5000, icon: CANDY_ICON }],
    limit: { max: 1, perAccount: true, reset: 'None' },
    desc: 'หน้ากากเพชฌฆาตแสงจันทร์ (Moonlit Executioner Mask)'
  },
  {
    itemId: 91009, name: 'Moonlit Devil Horn', type: 'Equipment', equipType: 'HeadMid', rarity: 'epic', price: 5000000, bound: true,
    icon: 'https://www.aetheria-online.in.th/art/icons/items/devil-horn.webp',
    cost: [{ itemId: 90989, name: 'Lotus Candle', amount: 5000, qty: 5000, icon: CANDY_ICON }],
    limit: { max: 1, perAccount: true, reset: 'None' },
    desc: 'เขาปีศาจแสงจันทร์ (Moonlit Devil Horn)'
  }
];

const KRATHONG_LOOP_VER = 7;

const HALLOWEEN_RUNTIME_INSTALL_JS = `(() => {
  window.WITCH_HAZEL_ITEMS = ${JSON.stringify(WITCH_HAZEL_ITEMS)};
  const CFG_KEY = 'pelican_halloween_cfg';
  const EVENT_BUFF_POTIONS = [90351, 90352, 90353];
  const PROTECTED_EVENT_NAMES = new Set([
    'lotus candle', 'krathong box', 'krathong', 'loy krathong festival box',
    'halloween candy', 'golden pumpkin',
    'socket charm', 'lotus rune drill', 'mighty stone', 'refine luck stone',
    'epic weapon box', 'socketed weapon box', 'allstar box',
    'moonlit river wings', 'river daughter title', 'valor elixir'
  ]);
  const KRATHONG_WISHES = [
    'สุขสันต์วันลอยกระทง',
    'ขอให้โชคดีตลอดปี',
    'สาธุ ขอให้ดรอปของดีๆ',
    'ลอยทุกข์ลอยโศก ขอให้เจอแต่สิ่งดีๆ',
    'ขอให้สมหวังทุกประการ',
    'สุขภาพแข็งแรง เฮงๆ รวยๆ',
    'ขอให้มีแต่ความสุขความเจริญ',
    'เพี้ยง ขอให้เปิดกล่องได้ของแรร์',
    'วันเพ็ญเดือนสิบสอง ขอพรพระจันทร์',
    'ขอให้ฟาร์มลื่นๆ ได้การ์ดทอง',
    'หมดทุกข์หมดโศก โชคลาภไหลมา',
    'ขอพรแม่คงคาคุ้มครอง',
    'ขอให้ตีบวกติดรัวๆ',
    'เงินทองไหลมาเทมา',
    'ขอให้วันนี้เป็นวันที่ดี',
    'สาธุ ขอให้รวยๆ ปังๆ',
    'ขอให้เจอแต่คนดีๆ ตี้ดีๆ',
    'รับพรแสงจันทร์ โชคดีมีชัย',
    'ขอให้เดินทางปลอดภัย โชคดีตลอดไป',
    'อธิษฐานขอให้สมปรารถนา',
    'ลอยเคราะห์ร้ายออกไป รับโชคใหญ่เข้ามา',
    'ขอให้ได้ของดีสมใจหวัง',
    'ค่ำคืนพระจันทร์เต็มดวง ขอให้มีความสุข',
    'สาธุ เฮงๆ ปังๆ ตลอดเทศกาล',
    'ขอให้การงานการเงินราบรื่น',
    'ขอให้ได้การ์ดบอสสักใบ',
    'ขอพรแห่งสายน้ำนำความร่มเย็นมาให้',
    'สุขใจวันลอยกระทง ขอให้โชคดี',
    'ขอให้เจาะรูติด ตีบวกผ่านฉลุย',
    'สาธุ ขอให้มีแต่เรื่องราวดีๆ เข้ามา'
  ];
  if (!window.__halloweenExchangeConfig) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CFG_KEY) || 'null'); } catch (_) {}
    window.__halloweenExchangeConfig = {
      enabled: (saved && typeof saved.enabled === 'boolean') ? saved.enabled : false,
      eventEnded: Boolean(saved && saved.eventEnded),
      autoOpenKrathongBox: (saved && typeof saved.autoOpenKrathongBox === 'boolean') ? saved.autoOpenKrathongBox : false,
      rules: (saved && saved.rules && typeof saved.rules === 'object') ? saved.rules : {},
      quotaState: (saved && saved.quotaState && typeof saved.quotaState === 'object') ? saved.quotaState : {}
    };
  } else if (typeof window.__halloweenExchangeConfig.autoOpenKrathongBox !== 'boolean') {
    window.__halloweenExchangeConfig.autoOpenKrathongBox = false;
  }
  window.saveHalloweenExchangeConfig = function () {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(window.__halloweenExchangeConfig)); } catch (_) {}
  };
  window.getHalloweenPeriodKey = function (reset) {
    const bkk = new Date(Date.now() + 7 * 3600000);
    const day = bkk.toISOString().slice(0, 10);
    if (reset === 'Daily') return 'D:' + day;
    if (reset === 'Weekly') {
      const dow = (bkk.getUTCDay() + 6) % 7;
      const mon = new Date(bkk.getTime() - dow * 86400000).toISOString().slice(0, 10);
      return 'W:' + mon;
    }
    if (reset === 'Monthly') return 'M:' + day.slice(0, 7);
    return 'FOREVER';
  };
  window.getKrathongClientSlotIndex = function () {
    if (typeof window.__pmKrathongSlotIndex === 'number' && window.__pmKrathongSlotIndex >= 0) {
      return Math.floor(window.__pmKrathongSlotIndex);
    }
    const seedStr = String(
      window.__pmProfileId ||
      window.__currentCharName ||
      (window.__authConfig && window.__authConfig.username) ||
      (typeof window.getLiveCharacterData === 'function' && (window.getLiveCharacterData()?.name || window.getLiveCharacterData()?.characterName)) ||
      '0'
    );
    const mNum = seedStr.match(/(\d+)$/);
    if (mNum && seedStr.length < 15) {
      return Math.max(0, (parseInt(mNum[1], 10) || 1) - 1) % 32;
    }
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
      h ^= seedStr.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 32;
  };
  window.checkKrathongWaveGate = function (manual = false) {
    if (manual) return { allowed: true };
    const now = Date.now();
    const WAVE_SIZE = 4; // มาทีละ 4 จอต่อรอบ
    const WAVE_INTERVAL_MS = 25 * 60 * 1000; // ห่างกันรอบละ 25 นาที (ช่วง 20-30 นาที)
    const INTRA_WAVE_GAP_MS = 90 * 1000; // ในกลุ่ม 4 จอเดียวกัน ทยอยออกห่างกันจอละ 1.5 นาที
    const bkk = new Date(now + 7 * 3600000);
    const dayKey = bkk.toISOString().slice(0, 10);
    if (window.__krathongTripApprovedDay === dayKey && (now - (window.__krathongTripApprovedAt || 0)) < 15 * 60 * 1000) {
      return { allowed: true };
    }
    const slotIdx = window.getKrathongClientSlotIndex();
    const waveIdx = Math.floor(slotIdx / WAVE_SIZE);
    const posInWave = slotIdx % WAVE_SIZE;
    const jitterMs = ((slotIdx * 23) % 45) * 1000;
    const bkkMidnightUtcMs = Date.UTC(bkk.getUTCFullYear(), bkk.getUTCMonth(), bkk.getUTCDate()) - 7 * 3600000;
    const sinceMidnightMs = now - bkkMidnightUtcMs;
    const midnightTargetOffsetMs = (90 * 1000) + (waveIdx * WAVE_INTERVAL_MS) + (posInWave * INTRA_WAVE_GAP_MS) + jitterMs;

    // 1. ช่วงหลังเที่ยงคืน (รีเซ็ตรายวัน): แบ่งเป็นรอบ รอบละ 4 จอ ห่างกันรอบละ 25 นาที
    if (sinceMidnightMs >= 0 && sinceMidnightMs < midnightTargetOffsetMs) {
      const waitMs = midnightTargetOffsetMs - sinceMidnightMs;
      return {
        allowed: false,
        waitMs,
        waveNum: waveIdx + 1,
        slotNum: slotIdx + 1,
        reason: 'midnight-wave'
      };
    }

    // 2. คิวกลางระหว่างจอในเครื่องเดียวกัน (กรณีสะสมเทียนครบพร้อมกันระหว่างวัน หรือเพิ่งเปิดระบบพร้อมกัน)
    const actorId = String(window.__pmProfileId || ('slot_' + slotIdx));
    const QUEUE_KEY = 'pmhee_shared_krathong_wave_v1';
    try {
      let qState = { anchorAt: 0, slots: {} };
      const raw = localStorage.getItem(QUEUE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          qState.anchorAt = Number(parsed.anchorAt) || 0;
          qState.slots = (parsed.slots && typeof parsed.slots === 'object') ? parsed.slots : {};
        }
      }
      // ล้างรายการคิวเก่าที่ผ่านไปแล้วเกิน 25 นาที
      const activeEntries = [];
      for (const [k, v] of Object.entries(qState.slots)) {
        if (!v || typeof v !== 'object' || !v.goAt || v.goAt < now - WAVE_INTERVAL_MS || v.goAt > now + 12 * 3600000) {
          delete qState.slots[k];
        } else {
          activeEntries.push([k, v]);
        }
      }
      let myEntry = qState.slots[actorId];
      if (!myEntry || !myEntry.goAt) {
        const idxInQueue = activeEntries.length;
        const qWaveIdx = Math.floor(idxInQueue / WAVE_SIZE);
        const qPosInWave = idxInQueue % WAVE_SIZE;
        const baseAnchor = (activeEntries.length > 0 && qState.anchorAt > now - WAVE_INTERVAL_MS)
          ? qState.anchorAt
          : now;
        if (activeEntries.length === 0 || qState.anchorAt <= now - WAVE_INTERVAL_MS) {
          qState.anchorAt = baseAnchor;
        }
        const goAt = baseAnchor + (qWaveIdx * WAVE_INTERVAL_MS) + (qPosInWave * INTRA_WAVE_GAP_MS) + ((slotIdx * 17) % 30) * 1000;
        myEntry = { goAt, waveNum: qWaveIdx + 1, updatedAt: now };
        qState.slots[actorId] = myEntry;
        try { localStorage.setItem(QUEUE_KEY, JSON.stringify(qState)); } catch (_) {}
      }
      if (myEntry.goAt > now + 2500) {
        return {
          allowed: false,
          waitMs: myEntry.goAt - now,
          waveNum: myEntry.waveNum || (waveIdx + 1),
          slotNum: slotIdx + 1,
          reason: 'shared-wave'
        };
      }
    } catch (_) {}

    window.__krathongTripApprovedDay = dayKey;
    window.__krathongTripApprovedAt = now;
    return { allowed: true, waveNum: waveIdx + 1, slotNum: slotIdx + 1 };
  };
  window.spreadChannelBeforeKrathongWalk = async function (room, manual = false) {
    if (window.__krathongChannelSpreadDoneThisTrip) return false;
    if (!manual && (
      window.__isShopping ||
      window.__isStoring ||
      window.__isWalkingToMap ||
      window.__isNavigating ||
      window.__alicePollInterval != null ||
      window.__isGearRefining ||
      window.__isChangingJob ||
      window.__isWeightScrollBusy ||
      window.__isManualSelling ||
      window.__isAutoSellingNow ||
      window.__isConsolidating ||
      window.__consolidationPending ||
      window.__senderTradeBusy ||
      (typeof isCharacterOverweight === 'function' && isCharacterOverweight()) ||
      document.querySelector('.human-check')
    )) {
      return false;
    }
    window.__krathongChannelSpreadDoneThisTrip = true;
    try {
      if (typeof window.getChannelsList !== 'function' || typeof window.switchChannel !== 'function') return false;
      const res = await window.getChannelsList(3000);
      if (!res || !res.success || !res.data || !Array.isArray(res.data.channels)) return false;
      if (res.data.cooldownUntil && res.data.cooldownUntil > Date.now()) return false;
      const activeRoom = getActiveOpenGameRoom(manual) || room;
      const currentCh = Number((activeRoom && activeRoom.state && activeRoom.state.channel) || res.currentCh || 1);
      const mapId = (activeRoom && activeRoom.state && activeRoom.state.mapId) || null;
      const hardCap = Number(res.data.hardCap) || 40;
      const safeChannels = res.data.channels.filter(c =>
        c &&
        !(typeof window.isPkChannelEntry === 'function' && window.isPkChannelEntry(c)) &&
        !(typeof window.isShutChannelEntry === 'function' && window.isShutChannelEntry(c)) &&
        !(typeof window.isTemporarilyBlockedChannel === 'function' && window.isTemporarilyBlockedChannel(c.channel, mapId)) &&
        Number.isFinite(Number(c.channel)) &&
        (Number(c.players) || 0) < Math.max(5, hardCap - 3)
      );
      if (safeChannels.length <= 1) return false;
      safeChannels.sort((a, b) => (Number(a.players) || 0) - (Number(b.players) || 0) || Number(a.channel) - Number(b.channel));
      const slotIdx = window.getKrathongClientSlotIndex();
      const poolSize = Math.min(safeChannels.length, 6);
      const chosen = safeChannels[slotIdx % poolSize];
      if (!chosen || Number(chosen.channel) === currentCh) return false;
      window.__halloweenLastLog = '🌐 แยก Channel ในเมืองหลวง (CH ' + currentCh + ' -> CH ' + chosen.channel + ') ก่อนเดินไปแลก/ลอยกระทง';
      console.log('%c[PmheeAether LoyKrathong] ' + window.__halloweenLastLog, 'color: #38bdf8; font-weight: bold;');
      await window.switchChannel(Number(chosen.channel), 4500);
      window.__gameRoom = null;
      window.__colyseusRoom = null;
      window.__gameRoomScannedAt = 0;
      const waitStart = Date.now();
      while (Date.now() - waitStart < 2400) {
        await new Promise(r => setTimeout(r, 220));
        const nr = getActiveOpenGameRoom(true);
        let npcCount = 0;
        if (nr && nr.state && nr.state.npcs && typeof nr.state.npcs.forEach === 'function') {
          nr.state.npcs.forEach(() => { npcCount++; });
        }
        if (npcCount > 0) break;
      }
      return true;
    } catch (_) {
      return false;
    }
  };
  window.syncHalloweenWhitelist = function () {
    const cfg = window.__halloweenExchangeConfig || {};
    const sellCfg = window.__sellConfig;
    if (!sellCfg || typeof sellCfg !== 'object' || typeof sellCfg.weaponRarity !== 'string') {
      return (sellCfg && sellCfg.whitelist) || '';
    }
    const rules = cfg.rules || {};
    const anyAutoUse = Boolean(cfg.autoOpenKrathongBox) || Object.values(rules).some(r => r && (r.enabled || r.autoUse));
    if (!cfg.enabled && !anyAutoUse) {
      return sellCfg.whitelist || '';
    }
    const enabledNames = ['Lotus Candle', 'Krathong Box', 'Krathong', 'Loy Krathong Festival Box'];
    (window.WITCH_HAZEL_ITEMS || []).forEach(it => {
      const r = rules[String(it.itemId)];
      if (r && (r.enabled || r.autoUse)) enabledNames.push(it.name);
    });
    const list = String(sellCfg.whitelist || '').split(',').map(s => s.trim()).filter(Boolean);
    let changed = false;
    enabledNames.forEach(name => {
      if (!list.some(x => x.toLowerCase() === name.toLowerCase())) {
        list.push(name);
        changed = true;
      }
    });
    if (changed) {
      sellCfg.whitelist = list.join(', ');
      try { localStorage.setItem('pelican_sell_cfg', JSON.stringify(sellCfg)); } catch (_) {}
      const wlTextarea = document.getElementById('p-sell-whitelist');
      if (wlTextarea) wlTextarea.value = sellCfg.whitelist;
    }
    return sellCfg.whitelist;
  };
  window.isHalloweenExchangeProtectedItem = function (itemName) {
    if (!itemName) return false;
    const clean = String(itemName).trim().toLowerCase();
    if (PROTECTED_EVENT_NAMES.has(clean)) return true;
    const rules = (window.__halloweenExchangeConfig && window.__halloweenExchangeConfig.rules) || {};
    return (window.WITCH_HAZEL_ITEMS || []).some(it => {
      const r = rules[String(it.itemId)];
      return r && (r.enabled || r.autoUse) && it.name.toLowerCase() === clean;
    });
  };
  if (typeof window.isSellWhitelisted === 'function' && !window.__hwWlHooked) {
    const origWl = window.isSellWhitelisted;
    window.isSellWhitelisted = function (itemName, customWhitelistStr) {
      const defWl = (window.__sellConfig && window.__sellConfig.whitelist) || '';
      if ((customWhitelistStr === undefined || customWhitelistStr === defWl) && window.isHalloweenExchangeProtectedItem && window.isHalloweenExchangeProtectedItem(itemName)) {
        return true;
      }
      return origWl.call(this, itemName, customWhitelistStr);
    };
    window.__hwWlHooked = true;
  }
  function getActiveOpenGameRoom(manual) {
    if (typeof window.isGameLoadingOrPreWorld === 'function' && window.isGameLoadingOrPreWorld()) return null;
    const room = ${ROOM_JS} || window.__colyseusRoom || window.__activeRoom || Array.from(window.__trackedRooms || []).find(r => r && r.connection?.isOpen);
    if (!room || typeof room.send !== 'function' || (room.connection && room.connection.isOpen === false)) return null;
    const minAge = manual ? 1500 : 4000;
    if (room.__pmAttachedAt && (Date.now() - room.__pmAttachedAt) < minAge) return null;
    return room;
  }
  function getAuthoritativeLiveInventory() {
    if (typeof window.isGameLoadingOrPreWorld === 'function' && window.isGameLoadingOrPreWorld()) return null;
    if ((!window.__latestInventory || window.__latestInventory.__fromCache) && typeof window.getLiveInventoryData === 'function') {
      try { window.getLiveInventoryData(); } catch (_) {}
    }
    const inv = window.__latestInventory;
    if (!inv || inv.__fromCache || !Array.isArray(inv.items)) return null;
    return inv;
  }
  window.closeGameBoxResultModal = function () {
    let closed = false;
    document.querySelectorAll('.box-result .qty-actions button.primary, .box-result button.primary, .box-result .win-close').forEach(btn => {
      try { btn.click(); closed = true; } catch (_) {}
    });
    return closed;
  };
  window.syncLoyKrathongAutoBuffPotions = function () {
    try {
      const room = getActiveOpenGameRoom(false);
      if (!room) return false;
      let charData = null;
      try {
        if (window.__pmLiveStoreGetters && typeof window.__pmLiveStoreGetters.character === 'function') {
          charData = window.__pmLiveStoreGetters.character() || null;
        }
      } catch (_) {}
      if (!charData) {
        charData = (typeof window.getLiveCharacterData === 'function') ? window.getLiveCharacterData() : (window.__latestCharacterData || null);
      }
      const curCfg = charData && charData.auto && charData.auto.config;
      if (!curCfg || typeof curCfg !== 'object' || (!('hpPercent' in curCfg) && !('skills' in curCfg) && !('buffItems' in curCfg))) return false;
      const rules = (window.__halloweenExchangeConfig && window.__halloweenExchangeConfig.rules) || {};
      if (!window.__lkSyncedBuffSet) window.__lkSyncedBuffSet = new Set();
      const wantBuffs = EVENT_BUFF_POTIONS.filter(id => Boolean(rules[String(id)] && rules[String(id)].autoUse));
      wantBuffs.forEach(id => window.__lkSyncedBuffSet.add(id));
      const disableBuffSet = new Set(
        EVENT_BUFF_POTIONS.filter(id => !(rules[String(id)] && rules[String(id)].autoUse) && window.__lkSyncedBuffSet.has(id))
      );
      const curList = Array.isArray(curCfg.buffItems)
        ? curCfg.buffItems.map(Number).filter(Number.isFinite)
        : [];
      const kept = curList.filter(id => !disableBuffSet.has(id) && !wantBuffs.includes(id));
      const nextBuffItems = Array.from(new Set([...wantBuffs, ...kept])).slice(0, 12);
      disableBuffSet.forEach(id => window.__lkSyncedBuffSet.delete(id));
      const same = nextBuffItems.length === curList.length && nextBuffItems.every((v, idx) => v === curList[idx]);
      if (same) return false;
      const baseNewConfig = Object.assign({}, curCfg, { buffItems: nextBuffItems });
      const newConfig = (typeof window.mergeInGameAutoConfigOverrides === 'function')
        ? window.mergeInGameAutoConfigOverrides(baseNewConfig)
        : baseNewConfig;
      room.send('auto_set', { config: newConfig });
      if (charData && charData.auto) {
        charData.auto.config = Object.assign({}, charData.auto.config, newConfig);
      }
      return true;
    } catch (_) {
      return false;
    }
  };
  window.floatKrathongsAtPond = async function (room, manual = false) {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const POND_X = 1664;
    const POND_WATER_Y = 1740;
    let floated = 0;
    for (let round = 0; round < 10; round++) {
      const activeRoom = getActiveOpenGameRoom(manual) || room;
      if (!activeRoom || (activeRoom.connection && activeRoom.connection.isOpen === false)) break;
      const isCap = typeof window.isInCapital === 'function'
        ? window.isInCapital()
        : /เมืองหลวง|โซลเฮเวน|capital/i.test((typeof window.getCurrentMapName === 'function' ? window.getCurrentMapName() : '') || (activeRoom.state && activeRoom.state.mapId) || '');
      if (!isCap) break;
      const inv = getAuthoritativeLiveInventory();
      if (!inv) break;
      const krathongItem = inv.items.find(x => x && Number(x.itemId) === 90991 && (Number(x.qty) || 0) > 0 && Number.isInteger(Number(x.slot)));
      if (!krathongItem) break;
      const countBefore = inv.items.filter(x => x && Number(x.itemId) === 90991).reduce((s, x) => s + (Number(x.qty) || 0), 0);
      const getMe = () => (activeRoom.state && activeRoom.state.players && typeof activeRoom.state.players.get === 'function')
        ? activeRoom.state.players.get(activeRoom.sessionId)
        : null;
      let me = getMe();
      const seedStr = String(activeRoom.sessionId || window.__pmProfileId || '') + ':' + round;
      let hash = 0;
      for (let i = 0; i < seedStr.length; i++) hash = ((hash << 5) - hash + seedStr.charCodeAt(i)) | 0;
      const norm = ((Math.abs(hash) % 1000) / 1000);
      const theta = (0.22 + norm * 0.56) * Math.PI;
      const rimX = Math.round(POND_X + Math.cos(theta) * 162);
      const rimY = Math.round(POND_WATER_Y + Math.sin(theta) * 132);
      if (me && Number.isFinite(Number(me.x)) && Math.hypot(me.x - POND_X, me.y - (POND_WATER_Y + 35)) > 195) {
        const walkStart = Date.now();
        let lastMove = 0;
        while (Date.now() - walkStart < 14000) {
          if (!manual && (window.__isShopping || window.__isConsolidating || document.querySelector('.human-check'))) break;
          me = getMe();
          if (me && (Math.hypot(me.x - rimX, me.y - rimY) <= 48 || Math.hypot(me.x - POND_X, me.y - (POND_WATER_Y + 35)) <= 180)) break;
          if (Date.now() - lastMove > 1700) {
            lastMove = Date.now();
            try { activeRoom.send('move_to', { x: rimX, y: rimY }); } catch (_) {}
          }
          await sleep(250);
        }
        await sleep(300);
      }
      me = getMe();
      if (me && Number.isFinite(Number(me.x)) && Math.hypot(me.x - POND_X, me.y - (POND_WATER_Y + 35)) > 240) {
        break;
      }
      let openMsg = null;
      let alertMsg = null;
      let unsubOpen = null;
      let unsubAlert = null;
      try {
        if (typeof activeRoom.onMessage === 'function') {
          try { unsubOpen = activeRoom.onMessage('krathong_open', m => { openMsg = m || { ok: true }; }); } catch (_) {}
          try { unsubAlert = activeRoom.onMessage('alert', m => { alertMsg = m; }); } catch (_) {}
        }
        const freshInv = getAuthoritativeLiveInventory();
        const curItem = freshInv && freshInv.items.find(x => x && Number(x.itemId) === 90991 && (Number(x.qty) || 0) > 0 && Number.isInteger(Number(x.slot)));
        if (!curItem) break;
        activeRoom.send('inv_use', { slot: Number(curItem.slot) });
        for (let w = 0; w < 13 && !openMsg && !document.querySelector('.megaphone-window'); w++) {
          await sleep(200);
          if (alertMsg) break;
        }
        if (!openMsg && !document.querySelector('.megaphone-window')) {
          const retryX = POND_X + Math.round((Math.random() - 0.5) * 44);
          const retryY = 1860;
          alertMsg = null;
          try { activeRoom.send('move_to', { x: retryX, y: retryY }); } catch (_) {}
          for (let w = 0; w < 12; w++) {
            await sleep(250);
            me = getMe();
            if (me && Math.hypot(me.x - retryX, me.y - retryY) <= 40) break;
          }
          const invRetry = getAuthoritativeLiveInventory();
          const itemRetry = invRetry && invRetry.items.find(x => x && Number(x.itemId) === 90991 && (Number(x.qty) || 0) > 0 && Number.isInteger(Number(x.slot)));
          if (itemRetry) {
            activeRoom.send('inv_use', { slot: Number(itemRetry.slot) });
            for (let w = 0; w < 13 && !openMsg && !document.querySelector('.megaphone-window'); w++) {
              await sleep(200);
            }
          }
        }
        if (openMsg || document.querySelector('.megaphone-window')) {
          await sleep(550 + Math.floor(Math.random() * 400));
          const wish = KRATHONG_WISHES[Math.floor(Math.random() * KRATHONG_WISHES.length)] || 'สุขสันต์วันลอยกระทง';
          const targetSlot = Number((openMsg && openMsg.slot !== undefined) ? openMsg.slot : curItem.slot);
          activeRoom.send('krathong_send', { slot: targetSlot, wish });
          for (let w = 0; w < 12; w++) {
            await sleep(200);
            const afterInv = getAuthoritativeLiveInventory();
            const countAfter = afterInv ? afterInv.items.filter(x => x && Number(x.itemId) === 90991).reduce((s, x) => s + (Number(x.qty) || 0), 0) : countBefore;
            if (countAfter < countBefore) break;
          }
          document.querySelectorAll('.megaphone-window .win-close').forEach(b => { try { b.click(); } catch (_) {} });
        }
      } finally {
        if (typeof unsubOpen === 'function') { try { unsubOpen(); } catch (_) {} }
        if (typeof unsubAlert === 'function') { try { unsubAlert(); } catch (_) {} }
      }
      const checkInv = getAuthoritativeLiveInventory();
      const countNow = checkInv ? checkInv.items.filter(x => x && Number(x.itemId) === 90991).reduce((s, x) => s + (Number(x.qty) || 0), 0) : countBefore;
      if (countNow < countBefore) {
        floated += (countBefore - countNow);
        window.__krathongFloatFails = 0;
        window.__krathongFloatCooldownUntil = 0;
        window.__halloweenLastLog = '🪷 ลอยกระทงอธิษฐานที่สระกลางเมืองสำเร็จ (' + floated + ' ชิ้น)';
        console.log('%c[PmheeAether LoyKrathong] ' + window.__halloweenLastLog, 'color: #34d399; font-weight: bold;');
      } else {
        window.__krathongFloatFails = (window.__krathongFloatFails || 0) + 1;
        if (window.__krathongFloatFails >= 2) {
          window.__krathongFloatCooldownUntil = Date.now() + 10 * 60 * 1000;
        }
        break;
      }
    }
    return floated;
  };
  window.runLoyKrathongAutoUseInBag = async function (manual = false) {
    if (window.__isUsingEventItems) {
      return { success: false, busy: true, message: 'กำลังเปิดกล่อง/ใช้งานของกิจกรรมลอยกระทงอยู่...' };
    }
    const room = getActiveOpenGameRoom(manual);
    if (!room) {
      return manual ? { success: false, error: 'ยังไม่ได้เชื่อมต่อเข้าสู่แผนที่เกม หรือเกมกำลังโหลดอยู่' } : false;
    }
    if (!manual && (
      window.__isShopping ||
      window.__isStoring ||
      window.__isWalkingToMap ||
      window.__isNavigating ||
      window.__alicePollInterval != null ||
      window.__isGearRefining ||
      window.__isChangingJob ||
      window.__isWeightScrollBusy ||
      window.__isManualSelling ||
      window.__isAutoSellingNow ||
      window.__isConsolidating ||
      window.__consolidationPending ||
      window.__senderTradeBusy ||
      (typeof isCharacterOverweight === 'function' && isCharacterOverweight()) ||
      document.querySelector('.human-check')
    )) {
      return false;
    }
    const inv0 = getAuthoritativeLiveInventory();
    if (!inv0) {
      return manual ? { success: false, error: 'กำลังรอข้อมูลกระเป๋าล่าสุดจากเซิร์ฟเวอร์' } : false;
    }
    window.syncLoyKrathongAutoBuffPotions();
    const cfg = window.__halloweenExchangeConfig || {};
    const rules = cfg.rules || {};
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const actionsDone = [];
    const wantKrathongBox = Boolean(cfg.autoOpenKrathongBox);
    const wantFestivalBox = Boolean(rules['91036'] && rules['91036'].autoUse);
    const wantFloatKrathong = Boolean(rules['90991'] && rules['90991'].autoUse);
    const enabledPotions = EVENT_BUFF_POTIONS.filter(id => Boolean(rules[String(id)] && rules[String(id)].autoUse));
    if (!wantKrathongBox && !wantFestivalBox && !wantFloatKrathong && !enabledPotions.length) {
      if (manual) {
        return { success: false, error: 'ยังไม่ได้ติ๊กเปิด Auto Use หรือ Auto Open รายการใดเลย' };
      }
      return false;
    }
    window.__isUsingEventItems = true;
    try {
      const openBoxType = async (boxId, boxName) => {
        let openedTotal = 0;
        for (let batch = 0; batch < 25; batch++) {
          const rNow = getActiveOpenGameRoom(manual);
          const inv = getAuthoritativeLiveInventory();
          if (!rNow || !inv) break;
          const stack = inv.items.find(x => x && Number(x.itemId) === Number(boxId) && (Number(x.qty) || 0) > 0 && Number.isInteger(Number(x.slot)));
          if (!stack) break;
          const maxSlots = Number(inv.slots || inv.maxSlots) || 100;
          const usedSlots = inv.items.filter(Boolean).length;
          const freeSlots = maxSlots - usedSlots;
          if (freeSlots < 5) {
            window.__halloweenLastLog = '⚠️ ช่องกระเป๋าว่างเหลือ ' + freeSlots + ' ช่อง (< 5) — พักการเปิด ' + boxName + ' ชั่วคราวกันของล้น';
            break;
          }
          const countBefore = inv.items.filter(x => x && Number(x.itemId) === Number(boxId)).reduce((s, x) => s + (Number(x.qty) || 0), 0);
          const openQty = Math.min(Number(stack.qty) || 1, 200);
          if (openQty <= 1) {
            rNow.send('inv_use', { slot: Number(stack.slot) });
          } else {
            rNow.send('inv_use', { slot: Number(stack.slot), count: openQty });
          }
          let decreased = false;
          for (let w = 0; w < 15; w++) {
            await sleep(160);
            window.closeGameBoxResultModal();
            const invAfter = getAuthoritativeLiveInventory();
            if (invAfter) {
              const countAfter = invAfter.items.filter(x => x && Number(x.itemId) === Number(boxId)).reduce((s, x) => s + (Number(x.qty) || 0), 0);
              if (countAfter < countBefore) {
                openedTotal += (countBefore - countAfter);
                decreased = true;
                break;
              }
            }
          }
          await sleep(180);
          window.closeGameBoxResultModal();
          if (!decreased) break;
        }
        if (openedTotal > 0) {
          window.syncHalloweenWhitelist();
          actionsDone.push('เปิด ' + boxName + ' x' + openedTotal);
          window.__halloweenLastLog = '🎁 เปิด ' + boxName + ' สำเร็จ ' + openedTotal + ' กล่อง';
          console.log('%c[PmheeAether LoyKrathong] ' + window.__halloweenLastLog, 'color: #38bdf8; font-weight: bold;');
        }
        return openedTotal;
      };
      if (wantKrathongBox) {
        await openBoxType(90987, 'Krathong Box');
      }
      if (wantFestivalBox) {
        const openedFest = await openBoxType(91036, 'Loy Krathong Festival Box');
        if (openedFest > 0) {
          window.__halloweenNextTryAt = Math.min(window.__halloweenNextTryAt || 0, Date.now() + 2500);
        }
      }
      const isCap = typeof window.isInCapital === 'function'
        ? window.isInCapital()
        : /เมืองหลวง|โซลเฮเวน|capital/i.test((typeof window.getCurrentMapName === 'function' ? window.getCurrentMapName() : '') || (room.state && room.state.mapId) || '');
      if (enabledPotions.length > 0 && (!isCap || manual)) {
        if (!window.__lastEventPotionUsedAt) window.__lastEventPotionUsedAt = {};
        const invNow = getAuthoritativeLiveInventory();
        if (invNow) {
          for (const pid of enabledPotions) {
            const minGap = manual ? 15000 : 302000;
            if (Date.now() - (window.__lastEventPotionUsedAt[pid] || 0) < minGap) continue;
            const pot = invNow.items.find(x => x && Number(x.itemId) === Number(pid) && (Number(x.qty) || 0) > 0 && Number.isInteger(Number(x.slot)));
            if (!pot) continue;
            const rNow = getActiveOpenGameRoom(manual);
            if (!rNow) break;
            rNow.send('inv_use', { slot: Number(pot.slot) });
            window.__lastEventPotionUsedAt[pid] = Date.now();
            const pMeta = (window.WITCH_HAZEL_ITEMS || []).find(x => Number(x.itemId) === Number(pid));
            actionsDone.push('กดใช้ ' + ((pMeta && pMeta.name) || ('Potion #' + pid)) + ' x1');
            await sleep(220);
          }
        }
      }
      if (wantFloatKrathong && isCap && (manual || (window.__krathongFloatCooldownUntil || 0) <= Date.now())) {
        const invNow = getAuthoritativeLiveInventory();
        const hasKrathong = invNow && invNow.items.some(x => x && Number(x.itemId) === 90991 && (Number(x.qty) || 0) > 0);
        if (hasKrathong) {
          const floated = await window.floatKrathongsAtPond(room, manual);
          if (floated > 0) actionsDone.push('ลอยกระทง x' + floated);
        }
      }
      return {
        success: true,
        used: actionsDone.length > 0,
        summary: actionsDone.length > 0 ? actionsDone.join(', ') : 'ไม่มีไอเทมที่ต้องเปิดใช้ในขณะนี้ (หรือช่องกระเป๋าเต็ม)',
        status: window.getHalloweenExchangeStatus()
      };
    } finally {
      window.closeGameBoxResultModal();
      window.__isUsingEventItems = false;
    }
  };
  window.runHalloweenUseNow = async function () {
    const room = getActiveOpenGameRoom(true);
    if (!room) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม หรือเกมกำลังโหลดแผนที่อยู่' };
    const cfg = window.__halloweenExchangeConfig || {};
    const rules = cfg.rules || {};
    const res = await window.runLoyKrathongAutoUseInBag(true);
    const inv = getAuthoritativeLiveInventory();
    const hasKrathongLeft = Boolean(rules['90991'] && rules['90991'].autoUse && inv && inv.items.some(x => x && Number(x.itemId) === 90991 && (Number(x.qty) || 0) > 0));
    const isCap = typeof window.isInCapital === 'function'
      ? window.isInCapital()
      : /เมืองหลวง|โซลเฮเวน|capital/i.test((typeof window.getCurrentMapName === 'function' ? window.getCurrentMapName() : '') || (room.state && room.state.mapId) || '');
    if (hasKrathongLeft && !isCap) {
      const farm = window.__targetFarmMap || '';
      if (farm && !/เมืองหลวง|โซลเฮเวน/.test(farm)) {
        try { localStorage.setItem('pelican_job_return_map', farm); } catch (_) {}
      }
      window.__krathongFloatCooldownUntil = 0;
      window.__planJobChangeHoldUntil = Date.now() + 120000;
      if (typeof window.needTown === 'function') window.needTown('halloween');
      if (typeof window.planTripToCapital === 'function') window.planTripToCapital('halloween');
      else if (typeof window.goToCapital === 'function') window.goToCapital('halloween');
      const extraMsg = 'กำลังเดินทางกลับเมืองหลวงเพื่อนำกระทงไปลอยที่สระน้ำ';
      return {
        success: true,
        navigating: true,
        summary: (res && res.used ? (res.summary + ' · ') : '') + extraMsg,
        status: window.getHalloweenExchangeStatus()
      };
    }
    return res;
  };
  window.readLiveWitchShopState = function () {
    const rows = document.querySelectorAll('.shop-row');
    if (!rows.length) return null;
    for (const el of rows) {
      for (const k of Object.keys(el)) {
        if (k.startsWith('__reactFiber$')) {
          let f = el[k];
          while (f) {
            let s = f.memoizedState;
            while (s) {
              const v = s.memoizedState;
              const cand = (v && Array.isArray(v.items)) ? v : (v && v.value && Array.isArray(v.value.items) ? v.value : null);
              if (cand && (cand.shopId === 951 || /ลอยกระทง|นพมาศ|Noppamas/i.test(cand.name || ''))) return cand;
              s = s.next;
            }
            f = f.return;
          }
        }
      }
    }
    return null;
  };
  window.updateHalloweenQuotaFromShop = function (shopObj) {
    if (!shopObj || !Array.isArray(shopObj.items)) return;
    const cfg = window.__halloweenExchangeConfig;
    if (!cfg.quotaState) cfg.quotaState = {};
    shopObj.items.forEach(it => {
      if (!it || !it.itemId) return;
      const pKey = window.getHalloweenPeriodKey(it.limit && it.limit.reset);
      cfg.quotaState[String(it.itemId)] = {
        limitLeft: typeof it.limitLeft === 'number' ? it.limitLeft : (it.limit ? it.limit.max : -1),
        max: it.limit ? it.limit.max : -1,
        reset: it.limit ? it.limit.reset : 'None',
        periodKey: pKey,
        updatedAt: Date.now()
      };
    });
    window.saveHalloweenExchangeConfig();
  };
  window.getHalloweenExchangeStatus = function () {
    const liveShop = window.readLiveWitchShopState();
    if (liveShop) window.updateHalloweenQuotaFromShop(liveShop);
    const bag = (window.__latestInventory && Array.isArray(window.__latestInventory.items))
      ? window.__latestInventory.items.filter(Boolean)
      : ((typeof window.getBagItems === 'function') ? window.getBagItems() : []);
    const countItem = id => bag.filter(x => Number((x.raw && x.raw.itemId) ?? x.itemId ?? x.id) === Number(id)).reduce((s, x) => s + (Number(x.qty) || 0), 0);
    const candy = countItem(90989);
    const pumpkin = countItem(90987);
    const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
    const zeny = (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : 0);
    const cfg = window.__halloweenExchangeConfig || { enabled: true, autoOpenKrathongBox: false, rules: {}, quotaState: {} };
    const rules = cfg.rules || {};
    const qs = cfg.quotaState || {};
    const ownedByItem = {};
    const items = (window.WITCH_HAZEL_ITEMS || []).map(it => {
      const key = String(it.itemId);
      const r = rules[key] || { enabled: false, minQty: 1, autoUse: false };
      const minQty = Math.max(1, parseInt(r.minQty, 10) || 1);
      const q = qs[key];
      const pKey = window.getHalloweenPeriodKey(it.limit && it.limit.reset);
      const limitMax = it.limit ? it.limit.max : -1;
      const limitLeft = (q && q.periodKey === pKey && typeof q.limitLeft === 'number') ? q.limitLeft : limitMax;
      let maxByMaterials = 9999;
      (it.cost || []).forEach(c => {
        const have = Number(c.itemId) === 90989 ? candy : (Number(c.itemId) === 90987 ? pumpkin : countItem(c.itemId));
        maxByMaterials = Math.min(maxByMaterials, Math.floor(have / Math.max(1, c.amount)));
      });
      if (it.price > 0) {
        maxByMaterials = Math.min(maxByMaterials, Math.floor(zeny / it.price));
      }
      const exchangeableNow = limitLeft >= 0 ? Math.min(maxByMaterials, limitLeft) : maxByMaterials;
      const ownedInBag = countItem(it.itemId);
      ownedByItem[key] = ownedInBag;
      return {
        ...it,
        ownedInBag,
        limitLeft,
        limitMax,
        maxByMaterials,
        exchangeableNow,
        enabled: !!r.enabled,
        autoUse: !!r.autoUse,
        minQty,
        ready: !!r.enabled && exchangeableNow >= minQty && limitLeft !== 0
      };
    });
    return {
      success: true,
      enabled: cfg.enabled !== false && !cfg.eventEnded && !window.__halloweenEventEnded,
      eventEnded: Boolean(window.__halloweenEventEnded || cfg.eventEnded),
      autoOpenKrathongBox: Boolean(cfg.autoOpenKrathongBox),
      exchanging: !!(window.__isHalloweenExchanging || window.__isUsingEventItems),
      candy,
      pumpkin,
      lotusCandle: candy,
      krathongBox: pumpkin,
      zeny,
      lastLog: window.__halloweenLastLog || '',
      items,
      catalog: window.WITCH_HAZEL_ITEMS,
      config: {
        enabled: cfg.enabled !== false,
        autoOpenKrathongBox: Boolean(cfg.autoOpenKrathongBox),
        rules
      },
      live: {
        bagCounts: Object.assign({ 90989: candy, 90987: pumpkin, 90880: candy, 90881: pumpkin }, ownedByItem),
        ownedByItem,
        zeny,
        quotaState: qs
      }
    };
  };
  const clearHalloweenTownNeed = () => {
    window.__planJobChangeHoldUntil = 0;
    window.__krathongChannelSpreadDoneThisTrip = false;
    window.__krathongTripApprovedAt = 0;
    if (typeof window.doneTown === 'function') {
      try { window.doneTown('halloween'); } catch (_) {}
    }
    try {
      const pid = window.__pmProfileId;
      const keys = pid ? ['pelican_' + pid + '__town_needs', 'pelican_town_needs'] : ['pelican_town_needs'];
      for (const k of keys) {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const next = parsed.filter(x => x !== 'halloween');
          if (next.length !== parsed.length) localStorage.setItem(k, JSON.stringify(next));
        } else if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'halloween')) {
          delete parsed.halloween;
          localStorage.setItem(k, JSON.stringify(parsed));
        }
      }
    } catch (_) {}
  };
  window.runHalloweenExchangeStep = async function (manual = false, targetItemId = null) {
    if (window.__isHalloweenExchanging || window.__isUsingEventItems) {
      return { success: false, busy: true, message: 'กำลังดำเนินการแลก/เปิดใช้ของกิจกรรมลอยกระทงอยู่...' };
    }
    if (!manual && (window.__halloweenEventEnded || (window.__halloweenExchangeConfig && window.__halloweenExchangeConfig.eventEnded))) {
      clearHalloweenTownNeed();
      return false;
    }
    if (!manual && (window.__halloweenNextTryAt || 0) > Date.now()) return false;
    const isBusyForAutoHalloween = () => !manual && (
      window.__isWalkingToMap ||
      window.__isNavigating ||
      window.__alicePollInterval != null ||
      window.__isShopping ||
      window.__isStoring ||
      window.__isGearRefining ||
      window.__isChangingJob ||
      window.__isWeightScrollBusy ||
      window.__isManualSelling ||
      window.__isAutoSellingNow ||
      window.__isConsolidating ||
      window.__consolidationPending ||
      window.__senderTradeBusy ||
      (typeof isCharacterOverweight === 'function' && isCharacterOverweight()) ||
      document.querySelector('.human-check')
    );
    if (isBusyForAutoHalloween()) return false;
    const st = window.getHalloweenExchangeStatus();
    const cfg = window.__halloweenExchangeConfig || {};
    const rules = cfg.rules || {};
    const krathongItemStat = st.items.find(x => Number(x.itemId) === 90991);
    const needFloatExistingKrathong = !targetItemId
      && Boolean(rules['90991'] && rules['90991'].autoUse)
      && ((krathongItemStat && krathongItemStat.ownedInBag > 0) || false)
      && (manual || (window.__krathongFloatCooldownUntil || 0) <= Date.now());
    if (!manual && !st.enabled && !needFloatExistingKrathong) return false;
    const candidates = st.items.filter(it => {
      if (targetItemId && Number(it.itemId) !== Number(targetItemId)) return false;
      if (manual && targetItemId) return it.exchangeableNow >= 1;
      if (manual) return it.enabled && it.exchangeableNow >= 1;
      return st.enabled && it.ready;
    });
    if (!candidates.length && !needFloatExistingKrathong) {
      if (manual) return { success: false, error: 'วัตถุดิบ (เทียนดอกบัว / Zeny) ยังไม่พอแลก หรือครบโควต้าแล้ว' };
      return false;
    }
    let room = getActiveOpenGameRoom(manual);
    if (!room) {
      if (manual) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม หรือกำลังโหลดแผนที่อยู่' };
      return false;
    }
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const isCap = typeof window.isInCapital === 'function'
      ? window.isInCapital()
      : /เมืองหลวง|โซลเฮเวน|capital|crystal_hall|soulhaven/i.test((typeof window.getCurrentMapName === 'function' ? window.getCurrentMapName() : '') || (room.state && room.state.mapId) || '');
    if (isBusyForAutoHalloween()) return false;
    if (!isCap) {
      // NPC 243 (Nang Noppamas) was removed in Aetheria 2.0: never auto-spam town trips for obsolete Loy Krathong configs.
      if (!manual && !window.__pmAllowObsoleteKrathongAutoTrip && !cfg.eventActive) {
        clearHalloweenTownNeed();
        window.__halloweenNextTryAt = Date.now() + 60 * 60 * 1000;
        return false;
      }
      if (!manual && typeof window.checkKrathongWaveGate === 'function') {
        const gate = window.checkKrathongWaveGate(false);
        if (gate && !gate.allowed) {
          const waitMin = Math.max(1, Math.ceil((gate.waitMs || 60000) / 60000));
          window.__halloweenLastLog = '⏳ รอคิวแลกของลอยกระทง (รอบที่ ' + gate.waveNum + ' · จอที่ ' + gate.slotNum + ' · อีก ~' + waitMin + ' นาที) เพื่อกระจายเวลาไม่ให้ชนกัน';
          window.__halloweenNextTryAt = Date.now() + Math.min(30000, Math.max(5000, gate.waitMs || 15000));
          return false;
        }
      }
      window.__krathongChannelSpreadDoneThisTrip = false;
      const farm = window.__targetFarmMap || '';
      if (farm && !/เมืองหลวง|โซลเฮเวน|crystal_hall|soulhaven/i.test(farm)) {
        try { localStorage.setItem('pelican_job_return_map', farm); } catch (_) {}
      }
      window.__halloweenLastLog = candidates.length
        ? ('🪷 ของครบเงื่อนไขแลก (' + candidates.map(c => c.name + ' x' + c.exchangeableNow).join(', ') + ') -> เดินทางกลับเมืองหลวงไปหานางนพมาศ (Nang Noppamas)')
        : '🪷 มีกระทงในกระเป๋าและเปิด Auto Use -> เดินทางกลับสระน้ำเมืองหลวงเพื่อลอยกระทงรับพรแสงจันทร์';
      console.log('%c[PmheeAether LoyKrathong] ' + window.__halloweenLastLog, 'color: #fb923c; font-weight: bold;');
      window.__planJobChangeHoldUntil = Date.now() + 120000;
      if (typeof window.needTown === 'function') window.needTown('halloween');
      if (typeof window.planTripToCapital === 'function') window.planTripToCapital('halloween');
      else if (typeof window.goToCapital === 'function') window.goToCapital('halloween');
      window.__halloweenNextTryAt = Date.now() + 8000;
      return { success: true, navigating: true, message: window.__halloweenLastLog };
    }
    const shouldAbortMidStep = () => !manual && (
      !window.__isBotRunning ||
      window.__isShopping ||
      window.__isStoring ||
      window.__isConsolidating ||
      window.__consolidationPending ||
      document.querySelector('.human-check')
    );
    if (!candidates.length && needFloatExistingKrathong) {
      window.__isHalloweenExchanging = true;
      window.__planJobChangeHoldUntil = Date.now() + 45000;
      if (typeof window.needTown === 'function') window.needTown('halloween');
      if (typeof window.cancelGameAutoRoute === 'function') window.cancelGameAutoRoute();
      try {
        if (typeof window.spreadChannelBeforeKrathongWalk === 'function') {
          await window.spreadChannelBeforeKrathongWalk(room, manual);
          room = getActiveOpenGameRoom(manual) || room;
        }
        if (shouldAbortMidStep()) {
          clearHalloweenTownNeed();
          return false;
        }
        const useRes = await window.runLoyKrathongAutoUseInBag(true);
        window.__halloweenNextTryAt = Date.now() + 8000;
        clearHalloweenTownNeed();
        if (!shouldAbortMidStep() && typeof window.restoreFarmMapAfterJobChange === 'function') window.restoreFarmMapAfterJobChange('halloween');
        return { success: true, exchanged: [], summary: (useRes && useRes.summary) || 'ลอยกระทงเรียบร้อยแล้ว', status: window.getHalloweenExchangeStatus() };
      } finally {
        window.__isHalloweenExchanging = false;
      }
    }
    window.__isHalloweenExchanging = true;
    window.__planJobChangeHoldUntil = Date.now() + 60000;
    if (typeof window.needTown === 'function') window.needTown('halloween');
    if (typeof window.cancelGameAutoRoute === 'function') window.cancelGameAutoRoute();
    let unsubDlg = null, unsubShop = null;
    try {
      if (typeof window.spreadChannelBeforeKrathongWalk === 'function') {
        await window.spreadChannelBeforeKrathongWalk(room, manual);
        room = getActiveOpenGameRoom(manual) || room;
      }
      if (shouldAbortMidStep()) {
        clearHalloweenTownNeed();
        return false;
      }
      let witchKey = null;
      let witchNpc = null;
      if (room && room.state && room.state.npcs && typeof room.state.npcs.forEach === 'function') {
        room.state.npcs.forEach((n, k) => {
          if (!witchKey && n && (n.npcId === 243 || /Nang Noppamas|Noppamas|นางนพมาศ|นพมาศ/i.test(n.name || ''))) {
            witchKey = k;
            witchNpc = n;
          }
        });
      }
      if (!witchKey) {
        window.__halloweenEventEnded = true;
        window.__halloweenNextTryAt = Date.now() + 365 * 86400000;
        if (window.__halloweenExchangeConfig) {
          window.__halloweenExchangeConfig.enabled = false;
          window.__halloweenExchangeConfig.eventEnded = true;
          window.saveHalloweenExchangeConfig();
        }
        clearHalloweenTownNeed();
        if (typeof window.restoreFarmMapAfterJobChange === 'function') {
          try { window.restoreFarmMapAfterJobChange('halloween'); } catch (_) {}
        }
        return { success: false, eventEnded: true, error: 'ไม่พบ NPC นางนพมาศ (Nang Noppamas) ในเมืองหลวง (ปิดระบบแลกอัตโนมัติ)' };
      }
      window.syncHalloweenWhitelist();
      const closeAll = () => {
        if (!manual && (window.__isShopping || window.__isStoring)) return;
        document.querySelectorAll('.shop-window .win-close, .npc-dialog .win-close').forEach(b => { try { b.click(); } catch (_) {} });
        try { room.send('npc_close', {}); } catch (_) {}
      };
      if (witchNpc && Number.isFinite(Number(witchNpc.x)) && Number.isFinite(Number(witchNpc.y))) {
        const getMe = () => (room.state && room.state.players && typeof room.state.players.get === 'function') ? room.state.players.get(room.sessionId) : null;
        let me = getMe();
        if (me && Number.isFinite(Number(me.x)) && Math.hypot(me.x - witchNpc.x, me.y - witchNpc.y) > 115) {
          const walkStart = Date.now();
          let lastMove = 0;
          while (Date.now() - walkStart < 15000 && !shouldAbortMidStep()) {
            me = getMe();
            if (me && Math.hypot(me.x - witchNpc.x, me.y - witchNpc.y) <= 115) break;
            if (Date.now() - lastMove > 1800) {
              lastMove = Date.now();
              const targetWitchPos = (typeof window.getScatteredNpcApproachPos === 'function')
                ? window.getScatteredNpcApproachPos(witchNpc, me)
                : { x: Number(witchNpc.x), y: Number(witchNpc.y) };
              room.send('move_to', { x: Number(targetWitchPos.x), y: Number(targetWitchPos.y) });
            }
            await sleep(250);
          }
          await sleep(250);
        }
      }
      if (shouldAbortMidStep()) {
        clearHalloweenTownNeed();
        return false;
      }
      let netDlg = null, netShop = null;
      if (typeof room.onMessage === 'function') {
        try {
          unsubDlg = room.onMessage('npc_dialog', m => { if (m) netDlg = m; });
          unsubShop = room.onMessage('shop', m => {
            if (m && (m.shopId === 951 || /ลอยกระทง|นพมาศ|Noppamas/i.test(m.name || ''))) netShop = m;
          });
        } catch (_) {}
      }
      let shopObj = window.readLiveWitchShopState();
      if (!shopObj) {
        room.send('npc_talk', { npcKey: witchKey });
        let dlg = null;
        for (let i = 0; i < 100 && !dlg && !netDlg && !shopObj && !netShop && !shouldAbortMidStep(); i++) {
          if (i === 40 && !shouldAbortMidStep()) { try { room.send('npc_talk', { npcKey: witchKey }); } catch (_) {} }
          await sleep(200);
          shopObj = netShop || window.readLiveWitchShopState();
          dlg = document.querySelector('.npc-dialog:not(.guide-talk)');
        }
        if (shouldAbortMidStep()) {
          clearHalloweenTownNeed();
          return false;
        }
        if ((dlg || netDlg) && !shopObj) {
          const opts = netDlg && Array.isArray(netDlg.options)
            ? netDlg.options.map(s => String(s || '').trim())
            : Array.from((dlg ? dlg.querySelectorAll('.npc-options button') : [])).map(b => (b.innerText || '').replace(/^\\s*\\d+\\s*/, '').trim());
          let optIdx = opts.findIndex(o => /แลก|เทียน|รางวัล|ร้าน|กระทง|reward|shop|exchange/i.test(o));
          if (optIdx < 0) optIdx = 0;
          room.send('npc_option', { index: optIdx });
          for (let i = 0; i < 40 && !shopObj && !shouldAbortMidStep(); i++) {
            await sleep(200);
            shopObj = netShop || window.readLiveWitchShopState();
          }
        }
      }
      if (shouldAbortMidStep()) {
        clearHalloweenTownNeed();
        return false;
      }
      if (!shopObj) {
        closeAll();
        clearHalloweenTownNeed();
        window.__halloweenShopFailCount = (Number(window.__halloweenShopFailCount) || 0) + 1;
        if (window.__halloweenShopFailCount >= 3) {
          window.__halloweenEventEnded = true;
          window.__halloweenNextTryAt = Date.now() + 365 * 86400000;
          if (window.__halloweenExchangeConfig) {
            window.__halloweenExchangeConfig.enabled = false;
            window.__halloweenExchangeConfig.eventEnded = true;
            window.saveHalloweenExchangeConfig();
          }
        } else {
          window.__halloweenNextTryAt = Date.now() + 60000;
        }
        if (!shouldAbortMidStep() && typeof window.restoreFarmMapAfterJobChange === 'function') {
          try { window.restoreFarmMapAfterJobChange('halloween'); } catch (_) {}
        }
        return { success: false, error: 'เปิดหน้าต่างแลกของนางนพมาศ (Nang Noppamas) ไม่สำเร็จ' };
      }
      window.__halloweenShopFailCount = 0;
      window.updateHalloweenQuotaFromShop(shopObj);
      const fresh = window.getHalloweenExchangeStatus();
      let remCandy = fresh.candy;
      let remPumpkin = fresh.pumpkin;
      let remZeny = fresh.zeny;
      const lines = [];
      const exchangedSummary = [];
      for (const it of fresh.items) {
        const want = targetItemId
          ? (Number(it.itemId) === Number(targetItemId))
          : (manual ? it.enabled : it.ready);
        if (!want) continue;
        const liveIt = (shopObj.items || []).find(x => Number(x.itemId) === Number(it.itemId));
        const limLeft = liveIt && typeof liveIt.limitLeft === 'number' ? liveIt.limitLeft : it.limitLeft;
        if (limLeft === 0) continue;
        let maxNow = limLeft > 0 ? limLeft : 9999;
        (it.cost || []).forEach(c => {
          const pool = Number(c.itemId) === 90989 ? remCandy : (Number(c.itemId) === 90987 ? remPumpkin : 0);
          maxNow = Math.min(maxNow, Math.floor(pool / Math.max(1, c.amount)));
        });
        if (it.price > 0) maxNow = Math.min(maxNow, Math.floor(remZeny / it.price));
        const minReq = (manual && targetItemId) ? 1 : it.minQty;
        if (maxNow < minReq || maxNow <= 0) continue;
        lines.push({ itemId: Number(it.itemId), qty: maxNow });
        exchangedSummary.push(it.name + ' x' + maxNow);
        (it.cost || []).forEach(c => {
          if (Number(c.itemId) === 90989) remCandy -= c.amount * maxNow;
          if (Number(c.itemId) === 90987) remPumpkin -= c.amount * maxNow;
        });
        if (it.price > 0) remZeny -= it.price * maxNow;
        const qEntry = window.__halloweenExchangeConfig.quotaState[String(it.itemId)];
        if (qEntry && typeof qEntry.limitLeft === 'number' && qEntry.limitLeft > 0) {
          qEntry.limitLeft = Math.max(0, qEntry.limitLeft - maxNow);
        }
      }
      window.saveHalloweenExchangeConfig();
      if (!lines.length) {
        closeAll();
        if (needFloatExistingKrathong) {
          await sleep(300);
          await window.runLoyKrathongAutoUseInBag(false);
        }
        window.__halloweenLastLog = '⏭️ โควต้าของที่เลือกเต็มแล้ววันนี้ — เดินทางกลับแมพฟาร์ม';
        clearHalloweenTownNeed();
        if (!shouldAbortMidStep() && typeof window.restoreFarmMapAfterJobChange === 'function') window.restoreFarmMapAfterJobChange('halloween');
        return { success: false, error: 'โควต้าของที่เลือกเต็มแล้ว หรือเทียนดอกบัว/Zeny ไม่พอแลกตามจำนวนขั้นต่ำที่ตั้งไว้' };
      }
      netShop = null;
      const beforeCandy = fresh.candy;
      room.send('shop_buy_many', { lines });
      window.__halloweenLastLog = '✅ แลกสำเร็จ: ' + exchangedSummary.join(', ');
      console.log('%c[PmheeAether LoyKrathong] ' + window.__halloweenLastLog, 'color: #22c55e; font-weight: bold;');
      for (let i = 0; i < 12; i++) {
        await sleep(200);
        if (netShop) { window.updateHalloweenQuotaFromShop(netShop); break; }
        const curSt = window.getHalloweenExchangeStatus();
        if (curSt.candy < beforeCandy) break;
      }
      closeAll();
      await sleep(350);
      const autoUseRes = await window.runLoyKrathongAutoUseInBag(manual);
      if (autoUseRes && autoUseRes.used && autoUseRes.summary) {
        exchangedSummary.push(autoUseRes.summary);
        window.__halloweenLastLog = '✅ แลกและใช้งานสำเร็จ: ' + exchangedSummary.join(' · ');
      }
      window.__halloweenNextTryAt = Date.now() + 8000;
      clearHalloweenTownNeed();
      if (!shouldAbortMidStep() && typeof window.restoreFarmMapAfterJobChange === 'function') window.restoreFarmMapAfterJobChange('halloween');
      return { success: true, exchanged: lines, summary: exchangedSummary.join(' · '), status: window.getHalloweenExchangeStatus() };
    } finally {
      if (typeof unsubDlg === 'function') { try { unsubDlg(); } catch (_) {} }
      if (typeof unsubShop === 'function') { try { unsubShop(); } catch (_) {} }
      window.__isHalloweenExchanging = false;
    }
  };
  if (!window.__pmHalloweenLoopId || window.__pmHalloweenLoopVer !== ${KRATHONG_LOOP_VER}) {
    if (window.__pmHalloweenLoopId) { try { clearInterval(window.__pmHalloweenLoopId); } catch (_) {} }
    window.__pmHalloweenLoopVer = ${KRATHONG_LOOP_VER};
    if (typeof window.__halloweenEventEnded !== 'boolean') {
      window.__halloweenEventEnded = Boolean(window.__halloweenExchangeConfig && window.__halloweenExchangeConfig.eventEnded);
    }
    if (!window.__halloweenEventEnded && (window.__halloweenNextTryAt || 0) > Date.now() + 86400000) window.__halloweenNextTryAt = 0;
    window.__pmHalloweenLoopId = setInterval(async () => {
      try {
        const liveShop = window.readLiveWitchShopState && window.readLiveWitchShopState();
        if (liveShop && !window.__isHalloweenExchanging) window.updateHalloweenQuotaFromShop(liveShop);
        if (!window.__consolidationPending && !window.__isHalloweenExchanging && !window.__isUsingEventItems && !window.__isShopping && !window.__isStoring) {
          if (typeof window.runLoyKrathongAutoUseInBag === 'function') {
            await window.runLoyKrathongAutoUseInBag(false);
          }
          if (window.__isBotRunning && !window.__halloweenEventEnded && !(window.__halloweenExchangeConfig && window.__halloweenExchangeConfig.eventEnded) && !window.__isUsingEventItems && !window.__isShopping && !window.__isStoring) {
            await window.runHalloweenExchangeStep(false);
          }
        }
      } catch (_) {}
    }, 5000);
  }
})()`;

function buildHalloweenReadCode(slotIdx = -1, totalSlots = 0) {
  const slotAssignJs = (typeof slotIdx === 'number' && slotIdx >= 0)
    ? `window.__pmKrathongSlotIndex = ${Math.floor(slotIdx)}; window.__pmKrathongTotalSlots = ${Math.max(1, Math.floor(totalSlots) || 1)};`
    : '';
  return `(() => {
    ${slotAssignJs}
    ${HALLOWEEN_RUNTIME_INSTALL_JS};
    return window.getHalloweenExchangeStatus();
  })()`;
}

function sanitizeHalloweenRules(rawRules) {
  const cleanRules = {};
  const src = (rawRules && typeof rawRules === 'object') ? rawRules : {};
  WITCH_HAZEL_ITEMS.forEach(it => {
    const k = String(it.itemId);
    const r = src[k];
    if (r && typeof r === 'object') {
      cleanRules[k] = {
        enabled: !!r.enabled,
        minQty: Math.max(1, Math.min(9999, parseInt(r.minQty, 10) || 1)),
        autoUse: it.type === 'Consumable' ? !!r.autoUse : false
      };
    }
  });
  return cleanRules;
}

function buildHalloweenSaveCode(payload) {
  const enabled = payload.enabled !== undefined ? !!payload.enabled : true;
  const autoOpenKrathongBox = payload && payload.autoOpenKrathongBox !== undefined ? !!payload.autoOpenKrathongBox : false;
  const cleanRules = sanitizeHalloweenRules(payload && payload.rules);
  const anyAutoUse = autoOpenKrathongBox || Object.values(cleanRules).some(r => r && r.autoUse);
  return `(() => {
    ${HALLOWEEN_RUNTIME_INSTALL_JS};
    const cfg = window.__halloweenExchangeConfig;
    cfg.enabled = ${JSON.stringify(enabled)};
    cfg.autoOpenKrathongBox = ${JSON.stringify(autoOpenKrathongBox)};
    cfg.rules = ${JSON.stringify(cleanRules)};
    window.saveHalloweenExchangeConfig();
    const wl = window.syncHalloweenWhitelist();
    if (typeof window.syncLoyKrathongAutoBuffPotions === 'function') window.syncLoyKrathongAutoBuffPotions();
    if (${JSON.stringify(anyAutoUse)}) {
      setTimeout(() => {
        try { if (typeof window.runLoyKrathongAutoUseInBag === 'function') window.runLoyKrathongAutoUseInBag(false); } catch (_) {}
      }, 150);
    }
    return Object.assign(window.getHalloweenExchangeStatus(), { whitelist: wl });
  })()`;
}

function buildHalloweenExchangeNowCode(payload) {
  const itemId = payload && payload.itemId ? toInt(payload.itemId, 1, 10000000) : null;
  const hasRules = payload && payload.rules && typeof payload.rules === 'object';
  let saveSnippet = '';
  if (hasRules || (payload && payload.autoOpenKrathongBox !== undefined)) {
    const cleanRules = sanitizeHalloweenRules(payload && payload.rules);
    const setKbox = payload && payload.autoOpenKrathongBox !== undefined
      ? `cfg.autoOpenKrathongBox = ${JSON.stringify(!!payload.autoOpenKrathongBox)};`
      : '';
    saveSnippet = `
      const cfg = window.__halloweenExchangeConfig;
      ${hasRules ? `cfg.rules = ${JSON.stringify(cleanRules)};` : ''}
      ${setKbox}
      window.saveHalloweenExchangeConfig();
      window.syncHalloweenWhitelist();
      if (typeof window.syncLoyKrathongAutoBuffPotions === 'function') window.syncLoyKrathongAutoBuffPotions();
    `;
  }
  return `(async () => {
    ${HALLOWEEN_RUNTIME_INSTALL_JS};
    ${saveSnippet}
    return await window.runHalloweenExchangeStep(true, ${JSON.stringify(itemId)});
  })()`;
}

function buildHalloweenUseNowCode(payload) {
  const hasRules = payload && payload.rules && typeof payload.rules === 'object';
  let saveSnippet = '';
  if (hasRules || (payload && payload.autoOpenKrathongBox !== undefined)) {
    const cleanRules = sanitizeHalloweenRules(payload && payload.rules);
    const setKbox = payload && payload.autoOpenKrathongBox !== undefined
      ? `cfg.autoOpenKrathongBox = ${JSON.stringify(!!payload.autoOpenKrathongBox)};`
      : '';
    saveSnippet = `
      const cfg = window.__halloweenExchangeConfig;
      ${hasRules ? `cfg.rules = ${JSON.stringify(cleanRules)};` : ''}
      ${setKbox}
      window.saveHalloweenExchangeConfig();
      window.syncHalloweenWhitelist();
      if (typeof window.syncLoyKrathongAutoBuffPotions === 'function') window.syncLoyKrathongAutoBuffPotions();
    `;
  }
  return `(async () => {
    ${HALLOWEEN_RUNTIME_INSTALL_JS};
    ${saveSnippet}
    return await window.runHalloweenUseNow();
  })()`;
}

// ==========================================================================
// GLOBAL MARKET OVERVIEW ACROSS ALL PROFILES (/api/market/overview)
// ==========================================================================
const overviewMarketCache = new Map(); // profileId -> { updatedAt, active, closed, deliveries, activeLimit, premium, zeny }

function buildMarketGlobalRuntimeSnippet(globalSettings) {
  const gs = sanitizeGlobalMarketSettings(globalSettings);
  return `(() => {
    const gs = ${JSON.stringify(gs)};
    window.__pmMarketGlobalSettings = gs;
    let storedCfg = null;
    try {
      const pid = window.__pmProfileId;
      const raw = (pid && localStorage.getItem('pelican_' + pid + '__auto_market_sell_cfg')) || localStorage.getItem('pelican_auto_market_sell_cfg');
      if (raw) storedCfg = JSON.parse(raw);
    } catch (_) {}
    if (window.__autoMarketSellConfig && typeof window.__autoMarketSellConfig === 'object') {
      if ((!Array.isArray(window.__autoMarketSellConfig.rules) || window.__autoMarketSellConfig.rules.length === 0) && storedCfg && Array.isArray(storedCfg.rules) && storedCfg.rules.length > 0 && !window.__autoMarketSellConfig.__userClearedAt) {
        window.__autoMarketSellConfig = Object.assign({}, storedCfg, window.__autoMarketSellConfig, {
          enabled: storedCfg.enabled !== undefined ? Boolean(storedCfg.enabled) : Boolean(window.__autoMarketSellConfig.enabled),
          rules: storedCfg.rules
        });
      }
      window.__autoMarketSellConfig.durationHours = gs.durationHours;
      if (Array.isArray(window.__autoMarketSellConfig.rules) && window.__autoMarketSellConfig.rules.length > 0) {
        try { localStorage.setItem('pelican_auto_market_sell_cfg', JSON.stringify(window.__autoMarketSellConfig)); } catch (_) {}
      }
    } else if (storedCfg && typeof storedCfg === 'object' && Array.isArray(storedCfg.rules) && storedCfg.rules.length > 0) {
      storedCfg.durationHours = gs.durationHours;
      window.__autoMarketSellConfig = storedCfg;
      try { localStorage.setItem('pelican_auto_market_sell_cfg', JSON.stringify(storedCfg)); } catch (_) {}
    }
    const durSel1 = document.getElementById('p-autosell-duration-select');
    if (durSel1) durSel1.value = String(gs.durationHours);
    const durSel2 = document.getElementById('p-autosell-duration-select-hud');
    if (durSel2) durSel2.value = String(gs.durationHours);

    window.__pmUpdateMarketMineSnapshot = function(msg) {
      if (!msg || !Array.isArray(msg.active)) return;
      window.__lastMarketMine = msg;
      window.__lastMarketMineCheckTs = Date.now();
      window.__myMarketMineVerified = true;
      window.__myMarketActiveCount = msg.active.length;
      const counts = {};
      for (const a of msg.active) {
        if (!a) continue;
        const nm = String((a.item && a.item.name) || a.name || '').trim().toLowerCase();
        if (nm) counts[nm] = (counts[nm] || 0) + 1;
      }
      window.__myMarketActiveNameCounts = counts;
    };

    window.__pmRecordOptimisticMarketList = function(norm, itemName, qty, price, slotNum) {
      if (!norm) return;
      if (!window.__pmOptimisticListDedup) window.__pmOptimisticListDedup = {};
      const dKey = norm + ':' + String(slotNum ?? '');
      const nowTs = Date.now();
      if ((window.__pmOptimisticListDedup[dKey] || 0) > nowTs) return;
      window.__pmOptimisticListDedup[dKey] = nowTs + 3000;
      if (!window.__myMarketActiveNameCounts) window.__myMarketActiveNameCounts = {};
      window.__myMarketActiveNameCounts[norm] = (window.__myMarketActiveNameCounts[norm] || 0) + 1;
      if (!window.__pmRecentMinListedUntil) window.__pmRecentMinListedUntil = {};
      window.__pmRecentMinListedUntil[norm] = nowTs + 30000;
      if (window.__lastMarketMine && Array.isArray(window.__lastMarketMine.active)) {
        window.__lastMarketMine.active.push({
          listingId: -nowTs,
          qty: Number(qty) || 1,
          price: Number(price) || 0,
          item: { name: itemName || norm }
        });
        window.__myMarketActiveCount = window.__lastMarketMine.active.length;
      }
    };

    window.__pmHookMarketRoomSend = function(rm) {
      if (!rm || typeof rm.send !== 'function') return;
      if (typeof rm.onMessage === 'function' && !rm.__pmMineSnapshotHooked) {
        rm.__pmMineSnapshotHooked = true;
        try {
          rm.onMessage('market_mine', function(msg) {
            if (typeof window.__pmUpdateMarketMineSnapshot === 'function') {
              window.__pmUpdateMarketMineSnapshot(msg);
            }
          });
        } catch (_) {}
      }
      if (rm.__pmMarketSendGuardHookedV2) return;
      const hadDurationHook = Boolean(rm.__pmMarketDurationHooked);
      const origSend = rm.send.bind(rm);
      rm.send = function(type, payload, ...rest) {
        try {
          if (type === 'market' && payload && typeof payload === 'object' && payload.op === 'list') {
            if (!hadDurationHook && !window.__pmExplicitHoursOnce) {
              const gHours = Number((window.__pmMarketGlobalSettings && window.__pmMarketGlobalSettings.durationHours) || (window.__autoMarketSellConfig && window.__autoMarketSellConfig.durationHours));
              if ([12, 24, 48].includes(gHours)) {
                payload = Object.assign({}, payload, { hours: gHours });
              }
            }
            const bag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
            const slotItem = bag.find(b => b && Number(b.slot) === Number(payload.slot));
            const itemName = String((slotItem && slotItem.name) || '').trim();
            const norm = itemName.toLowerCase();
            if (norm && (window.__isAutoSellingNow || window.__pmAllowManualSingleRuleList)) {
              const rules = (window.__autoMarketSellConfig && Array.isArray(window.__autoMarketSellConfig.rules)) ? window.__autoMarketSellConfig.rules : [];
              const matchedRule = rules.find(r => r && r.enabled !== false && String(r.itemName || '').trim().toLowerCase() === norm);
              if (matchedRule && matchedRule.sellMode === 'min' && window.__isAutoSellingNow && !window.__pmAllowManualSingleRuleList) {
                const activeSame = (window.__myMarketActiveNameCounts && Number(window.__myMarketActiveNameCounts[norm])) || 0;
                const recentUntil = (window.__pmRecentMinListedUntil && Number(window.__pmRecentMinListedUntil[norm])) || 0;
                if (!window.__myMarketMineVerified || activeSame >= 1 || recentUntil > Date.now()) {
                  console.log('%c[PmheeAether AutoSell] ⏸️ ข้ามการลงขายซ้ำ ' + itemName + ' (ตั้งขายทีละชิ้น: มีวางขายในตลาดอยู่แล้ว รอขายออกก่อน)', 'color: #f59e0b;');
                  return;
                }
              }
              const rid = String((matchedRule && matchedRule.id) || '');
              const maxUnit = (matchedRule && !rid.startsWith('rule_sniper_') && !rid.startsWith('rule_relist_') && Number(matchedRule.maxUnitPrice) > 0)
                ? Math.max(0, Math.min(1000000000, Math.floor(Number(matchedRule.maxUnitPrice))))
                : 0;
              const pQty = Math.max(1, Number(payload.qty) || 1);
              if (maxUnit > 0 && Number(payload.price) > maxUnit * pQty) {
                const cappedTotal = maxUnit * pQty;
                console.log('%c[PmheeAether AutoSell] 🔒 จำกัดราคาตามเพดาน ' + itemName + ': ' + Math.round(Number(payload.price) / pQty).toLocaleString() + ' → ' + maxUnit.toLocaleString() + ' z/ชิ้น (รวม ' + cappedTotal.toLocaleString() + ' z)', 'color: #f59e0b; font-weight: bold;');
                payload = Object.assign({}, payload, { price: cappedTotal });
              }
            }
            if (norm && typeof window.__pmRecordOptimisticMarketList === 'function') {
              window.__pmRecordOptimisticMarketList(norm, itemName, payload.qty, payload.price, payload.slot);
            }
          }
        } catch (_) {}
        return origSend(type, payload, ...rest);
      };
      rm.__pmMarketDurationHooked = true;
      rm.__pmMarketSendGuardHookedV2 = true;
    };

    const curRoom = ${ROOM_JS};
    if (curRoom) window.__pmHookMarketRoomSend(curRoom);

    if (window.__pmMinSellRuntimePatchVer !== 1) {
      window.__pmMinSellRuntimePatchVer = 1;
      window.fetchMyMarketActiveCount = async function() {
        const room = ${ROOM_JS};
        if (room) window.__pmHookMarketRoomSend(room);
        if (!room || !room.connection?.isOpen) return window.__myMarketActiveCount || 0;
        return await new Promise((resolve) => {
          let done = false;
          const timer = setTimeout(() => {
            if (!done) {
              done = true;
              if (typeof unsub === 'function') unsub();
              if (Date.now() - (Number(window.__lastMarketMineCheckTs) || 0) > 90000) {
                window.__myMarketMineVerified = false;
              }
              resolve(window.__myMarketActiveCount || 0);
            }
          }, 3500);
          const unsub = room.onMessage('market_mine', (msg) => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              if (typeof unsub === 'function') unsub();
              const active = (msg && Array.isArray(msg.active)) ? msg.active : [];
              if (typeof window.__pmUpdateMarketMineSnapshot === 'function') {
                window.__pmUpdateMarketMineSnapshot(msg || { active });
              }
              const maxQuota = (typeof window.getEffectiveMarketMaxListings === 'function') ? window.getEffectiveMarketMaxListings() : 3;
              const badge = document.getElementById('p-autosell-quota-badge');
              if (badge) badge.innerText = 'โควตา: ' + active.length + '/' + maxQuota + ' รายการ';
              const badgeHud = document.getElementById('p-autosell-quota-badge-hud');
              if (badgeHud) badgeHud.innerText = 'โควตา: ' + active.length + '/' + maxQuota;
              resolve(active.length);
            }
          });
          room.send('market', { op: 'mine' });
        });
      };

      if (typeof window.sellSingleRuleNow === 'function' && !window.sellSingleRuleNow.__pmManualWrapped) {
        const origSingle = window.sellSingleRuleNow;
        const wrappedSingle = async function(ruleId) {
          window.__pmAllowManualSingleRuleList = true;
          try {
            return await origSingle.apply(this, arguments);
          } finally {
            window.__pmAllowManualSingleRuleList = false;
          }
        };
        wrappedSingle.__pmManualWrapped = true;
        window.sellSingleRuleNow = wrappedSingle;
      }

      if (typeof window.runAutoMarketSellCycle === 'function' && !window.runAutoMarketSellCycle.__pmMinWrapped) {
        const origCycle = window.runAutoMarketSellCycle;
        const wrappedCycle = async function(manual = false) {
          const room = ${ROOM_JS};
          if (room) window.__pmHookMarketRoomSend(room);
          const cfg = window.__autoMarketSellConfig;
          if (cfg && (cfg.enabled || manual) && (manual || window.__isBotRunning) && !window.__isAutoSellingNow) {
            try { await window.fetchMyMarketActiveCount(); } catch (_) {}
            if (!window.__autoSellRuleBackoffUntil) window.__autoSellRuleBackoffUntil = {};
            if (!(window.__pmMinHoldBackoffKeys instanceof Set)) window.__pmMinHoldBackoffKeys = new Set();
            const nowTs = Date.now();
            const counts = window.__myMarketActiveNameCounts || {};
            const recentMap = window.__pmRecentMinListedUntil || {};
            for (const r of (cfg.rules || [])) {
              if (!r || !r.itemName || r.enabled === false) continue;
              const norm = String(r.itemName).trim().toLowerCase();
              const rKey = r.id || norm;
              if (r.sellMode === 'min') {
                const alreadyActive = !window.__myMarketMineVerified || (Number(counts[norm]) || 0) >= 1 || (Number(recentMap[norm]) || 0) > nowTs;
                if (alreadyActive) {
                  if ((window.__autoSellRuleBackoffUntil[rKey] || 0) < nowTs + 22000) {
                    window.__autoSellRuleBackoffUntil[rKey] = nowTs + 22000;
                    window.__pmMinHoldBackoffKeys.add(rKey);
                  }
                } else if (window.__pmMinHoldBackoffKeys.has(rKey)) {
                  delete window.__autoSellRuleBackoffUntil[rKey];
                  window.__pmMinHoldBackoffKeys.delete(rKey);
                }
              } else if (window.__pmMinHoldBackoffKeys.has(rKey)) {
                delete window.__autoSellRuleBackoffUntil[rKey];
                window.__pmMinHoldBackoffKeys.delete(rKey);
              }
            }
          }
          return await origCycle.call(this, manual);
        };
        wrappedCycle.__pmMinWrapped = true;
        window.runAutoMarketSellCycle = wrappedCycle;
      }
    }

    if (!window.__pmSniperProtectedItems) window.__pmSniperProtectedItems = new Set();
    if (typeof window.isSellWhitelisted === 'function' && !window.__pmSniperWlHooked) {
      const origWl = window.isSellWhitelisted;
      window.isSellWhitelisted = function (nm, customWl) {
        if (nm && window.__pmSniperProtectedItems && window.__pmSniperProtectedItems.has(String(nm).trim().toLowerCase())) {
          return true;
        }
        return origWl.call(this, nm, customWl);
      };
      window.__pmSniperWlHooked = true;
    }
    if (typeof window.isGearKeptItem === 'function' && !window.__pmSocketGearKeptHooked) {
      const origIsGearKept = window.isGearKeptItem;
      window.isGearKeptItem = function (raw) {
        const res = origIsGearKept.apply(this, arguments);
        if (!res || !raw) return res;
        const item = raw.raw || raw;
        const nm = String(item.name || raw.name || '').trim().toLowerCase();
        const id = Number(item.itemId ?? item.id ?? raw.itemId ?? raw.id);
        const isSocketMat = id === 90889 || id === 91037 || id === 90207 ||
          /auger of spirit|สว่านวิญญาณ|lotus rune drill|สว่านรูนบัวหลวง|socket charm|ยันต์เจาะรู/i.test(nm);
        if (!isSocketMat) return res;
        const asRules = (window.__autoMarketSellConfig && Array.isArray(window.__autoMarketSellConfig.rules)) ? window.__autoMarketSellConfig.rules : [];
        if (nm && asRules.some(r => r && r.enabled !== false && String(r.itemName || '').trim().toLowerCase() === nm)) {
          return false;
        }
        const plan = window.__currentScriptPlan || {};
        const steps = (window.__planScriptEnabled && plan.gearPlan && Array.isArray(plan.gearPlan.steps)) ? plan.gearPlan.steps : [];
        const hasSocketStep = steps.some(x => x && x.kind === 'socket');
        if (!hasSocketStep) return false;
        return res;
      };
      window.__pmSocketGearKeptHooked = true;
    }

    if (!window.__pmKnownMyMarketItems || typeof window.__pmKnownMyMarketItems !== 'object') {
      window.__pmKnownMyMarketItems = {};
      try {
        const pid = window.__pmProfileId;
        const rawK = (pid && localStorage.getItem('pelican_' + pid + '__known_my_market_items')) || localStorage.getItem('pelican_known_my_market_items');
        if (rawK) {
          const parsedK = JSON.parse(rawK);
          if (parsedK && typeof parsedK === 'object') window.__pmKnownMyMarketItems = parsedK;
        }
      } catch (_) {}
    }

    window.__pmIsAllowedAutoRelistItem = function (normName) {
      if (!normName) return false;
      const n = String(normName).trim().toLowerCase();
      if (!n) return false;
      const inRules = Boolean(
        window.__autoMarketSellConfig &&
        Array.isArray(window.__autoMarketSellConfig.rules) &&
        window.__autoMarketSellConfig.rules.some(r => {
          if (!r || r.enabled === false) return false;
          const rid = String(r.id || '');
          const rNorm = String(r.itemName || r.name || '').trim().toLowerCase();
          if (rNorm !== n) return false;
          if (rid.startsWith('rule_sniper_') || rid.startsWith('rule_relist_')) {
            return Boolean(window.__pmSniperFlippedItems && window.__pmSniperFlippedItems[n]);
          }
          return true;
        })
      );
      if (inRules) return true;
      return Boolean(window.__pmSniperFlippedItems && window.__pmSniperFlippedItems[n]);
    };

    window.__pmSyncKnownMarketItems = function (mine) {
      if (!mine || typeof mine !== 'object') return;
      if (!window.__pmKnownMyMarketItems || typeof window.__pmKnownMyMarketItems !== 'object') {
        window.__pmKnownMyMarketItems = {};
      }
      if (!window.__pmSniperProtectedItems) window.__pmSniperProtectedItems = new Set();
      let changed = false;
      const nowTs = Date.now();
      for (const k of Object.keys(window.__pmKnownMyMarketItems)) {
        if (!window.__pmIsAllowedAutoRelistItem(k)) {
          delete window.__pmKnownMyMarketItems[k];
          window.__pmSniperProtectedItems.delete(k);
          changed = true;
        }
      }
      const allLists = []
        .concat(Array.isArray(mine.active) ? mine.active : [])
        .concat(Array.isArray(mine.closed) ? mine.closed.filter(c => c && (c.status === 'cancelled' || c.reason === 'cancelled')) : []);
      for (const entry of allLists) {
        if (!entry) continue;
        const totalPrice = Number(entry.price) || 0;
        if (totalPrice <= 50000) continue;
        const itemObj = entry.item || entry;
        const itemName = String((itemObj && itemObj.name) || entry.name || '').trim();
        if (!itemName) continue;
        const normName = itemName.toLowerCase();
        if (!window.__pmIsAllowedAutoRelistItem(normName)) continue;
        if (window.__pmSniperEvictedItemNames && window.__pmSniperEvictedItemNames.has(normName)) continue;
        const qty = Math.max(1, Number(entry.qty ?? (itemObj && itemObj.qty)) || 1);
        let unitPrice = Math.max(1, Math.round(totalPrice / qty));
        const rawFlip = window.__pmSniperFlippedItems && window.__pmSniperFlippedItems[normName];
        const flipRef = (rawFlip && typeof rawFlip === 'object') ? (Number(rawFlip.unitPrice || rawFlip.price) || 0) : (Number(rawFlip) || 0);
        const sniperFloor = Number(window.__pmSniperMinFloorItems && window.__pmSniperMinFloorItems[normName]) ||
          ((rawFlip && typeof rawFlip === 'object') ? (Number(rawFlip.minFloorUnitPrice) || 0) : 0);
        if (flipRef > 0 && unitPrice > flipRef * 1.15) {
          unitPrice = Math.max(flipRef, sniperFloor);
        }
        if (sniperFloor > 0 && unitPrice < sniperFloor) {
          unitPrice = sniperFloor;
        }
        const itemId = Number((itemObj && (itemObj.itemId ?? itemObj.id)) ?? entry.itemId) || 0;
        const refine = Number((itemObj && itemObj.refine) ?? entry.refine) || 0;
        window.__pmSniperProtectedItems.add(normName);
        const prev = window.__pmKnownMyMarketItems[normName];
        if (!prev || prev.unitPrice !== unitPrice || prev.itemId !== itemId) {
          window.__pmKnownMyMarketItems[normName] = {
            itemId,
            itemName,
            normName,
            refine,
            unitPrice,
            updatedAt: nowTs
          };
          changed = true;
        }
      }
      if (changed) {
        try {
          const pid = window.__pmProfileId;
          const kJson = JSON.stringify(window.__pmKnownMyMarketItems);
          localStorage.setItem('pelican_known_my_market_items', kJson);
          if (pid) localStorage.setItem('pelican_' + pid + '__known_my_market_items', kJson);
        } catch (_) {}
      }
    };
    if (window.__lastMarketMine) {
      try { window.__pmSyncKnownMarketItems(window.__lastMarketMine); } catch (_) {}
    }

    if (!Array.isArray(window.__pmAutoRelistAfterCancel)) {
      window.__pmAutoRelistAfterCancel = [];
      try {
        const pid = window.__pmProfileId;
        const rawQ = (pid && localStorage.getItem('pelican_' + pid + '__auto_relist_queue')) || localStorage.getItem('pelican_auto_relist_queue');
        if (rawQ) {
          const parsedQ = JSON.parse(rawQ);
          if (Array.isArray(parsedQ)) window.__pmAutoRelistAfterCancel = parsedQ;
        }
      } catch (_) {}
    }

    if (!(window.__pmSeenCancelledClosedIds instanceof Set)) {
      window.__pmSeenCancelledClosedIds = new Set();
      try {
        const pid = window.__pmProfileId;
        const rawS = (pid && localStorage.getItem('pelican_' + pid + '__seen_cancelled_ids')) || localStorage.getItem('pelican_seen_cancelled_ids');
        if (rawS) {
          const parsedS = JSON.parse(rawS);
          if (Array.isArray(parsedS)) {
            for (const id of parsedS) {
              if (Number(id) > 0) window.__pmSeenCancelledClosedIds.add(Number(id));
            }
          }
        }
      } catch (_) {}
    }

    window.__pmSaveAutoRelistState = function () {
      try {
        const pid = window.__pmProfileId;
        const qJson = JSON.stringify((window.__pmAutoRelistAfterCancel || []).slice(-60));
        localStorage.setItem('pelican_auto_relist_queue', qJson);
        if (pid) localStorage.setItem('pelican_' + pid + '__auto_relist_queue', qJson);
        const sJson = JSON.stringify(Array.from(window.__pmSeenCancelledClosedIds || []).slice(-250));
        localStorage.setItem('pelican_seen_cancelled_ids', sJson);
        if (pid) localStorage.setItem('pelican_' + pid + '__seen_cancelled_ids', sJson);
      } catch (_) {}
    };

    window.__pmQueueCancelledForRelist = function (targets) {
      if (!Array.isArray(targets) || targets.length === 0) return;
      if (!Array.isArray(window.__pmAutoRelistAfterCancel)) window.__pmAutoRelistAfterCancel = [];
      if (!window.__pmSniperProtectedItems) window.__pmSniperProtectedItems = new Set();
      const nowTs = Date.now();
      for (const t of targets) {
        if (!t) continue;
        const lid = Number(t.listingId ?? t.id) || 0;
        if (lid > 0 && window.__pmSeenCancelledClosedIds instanceof Set) {
          window.__pmSeenCancelledClosedIds.add(lid);
        }
        const itemObj = t.item || t;
        const itemName = String((itemObj && itemObj.name) || t.name || '').trim();
        if (!itemName) continue;
        const normName = itemName.toLowerCase();
        if (typeof window.__pmIsAllowedAutoRelistItem === 'function' && !window.__pmIsAllowedAutoRelistItem(normName)) {
          continue;
        }
        const itemId = Number((itemObj && (itemObj.itemId ?? itemObj.id)) ?? t.itemId) || 0;
        const refine = Number((itemObj && itemObj.refine) ?? t.refine) || 0;
        const qty = Math.max(1, Number(t.qty ?? (itemObj && itemObj.qty)) || 1);
        const totalPrice = Math.max(0, Number(t.price) || 0);
        let prevUnitPrice = totalPrice > 0 ? Math.max(1, Math.round(totalPrice / qty)) : 0;
        const rawFlip = window.__pmSniperFlippedItems && window.__pmSniperFlippedItems[normName];
        const flipRef = (rawFlip && typeof rawFlip === 'object') ? (Number(rawFlip.unitPrice || rawFlip.price) || 0) : (Number(rawFlip) || 0);
        const sniperFloor = Number(window.__pmSniperMinFloorItems && window.__pmSniperMinFloorItems[normName]) ||
          ((rawFlip && typeof rawFlip === 'object') ? (Number(rawFlip.minFloorUnitPrice) || 0) : 0);
        if (flipRef > 0 && prevUnitPrice > flipRef * 1.15) {
          prevUnitPrice = Math.max(flipRef, sniperFloor);
        }
        if (sniperFloor > 0 && prevUnitPrice > 0 && prevUnitPrice < sniperFloor) {
          prevUnitPrice = sniperFloor;
        }

        if (window.__pmSniperBlockCheapAutoSell && totalPrice > 0 && totalPrice <= 50000) continue;
        if (window.__pmSniperEvictedItemNames && window.__pmSniperEvictedItemNames.has(normName)) continue;

        window.__pmSniperProtectedItems.add(normName);
        const existing = window.__pmAutoRelistAfterCancel.find(
          x => x && x.normName === normName && Number(x.refine || 0) === refine
        );
        if (existing) {
          existing.qty = Math.max(Number(existing.qty) || 1, qty);
          if (prevUnitPrice > 0) existing.prevUnitPrice = prevUnitPrice;
          if (itemId > 0 && !existing.itemId) existing.itemId = itemId;
          existing.queuedAt = nowTs;
        } else {
          window.__pmAutoRelistAfterCancel.push({
            listingId: lid,
            itemId,
            itemName,
            normName,
            refine,
            qty,
            prevUnitPrice,
            queuedAt: nowTs
          });
        }
      }
      if (typeof window.__pmSaveAutoRelistState === 'function') window.__pmSaveAutoRelistState();
    };

    window.__pmProcessAutoRelistQueue = async function (rm) {
      if (window.__pmRelistingCancelledNow || window.__isAutoSellingNow || window.__pmAutoCancellingMarketNow) {
        return { relistedCount: 0 };
      }
      const room = rm || (${ROOM_JS});
      if (!room || !room.connection || !room.connection.isOpen) return { relistedCount: 0 };
      if (!Array.isArray(window.__pmAutoRelistAfterCancel)) window.__pmAutoRelistAfterCancel = [];
      if (!(window.__pmSeenCancelledClosedIds instanceof Set)) window.__pmSeenCancelledClosedIds = new Set();
      if (!window.__pmAutoRelistCooldownUntil) window.__pmAutoRelistCooldownUntil = {};
      if (!window.__pmSniperProtectedItems) window.__pmSniperProtectedItems = new Set();

      // Step A: Recover recently cancelled listings (> 50,000 z) from market_mine.closed ONLY for configured Auto-Sell or Sniper items
      if (window.__lastMarketMine && typeof window.__pmSyncKnownMarketItems === 'function') {
        try { window.__pmSyncKnownMarketItems(window.__lastMarketMine); } catch (_) {}
      }
      const closedList = (window.__lastMarketMine && Array.isArray(window.__lastMarketMine.closed))
        ? window.__lastMarketMine.closed
        : [];
      const newlyDiscoveredClosed = [];
      for (const c of closedList) {
        if (!c || (c.status !== 'cancelled' && c.reason !== 'cancelled')) continue;
        const lid = Number(c.listingId ?? c.id) || 0;
        if (lid > 0 && window.__pmSeenCancelledClosedIds.has(lid)) continue;
        if (lid > 0) window.__pmSeenCancelledClosedIds.add(lid);
        if ((Number(c.price) || 0) > 50000) {
          newlyDiscoveredClosed.push(c);
        }
      }
      if (newlyDiscoveredClosed.length > 0 && typeof window.__pmQueueCancelledForRelist === 'function') {
        window.__pmQueueCancelledForRelist(newlyDiscoveredClosed);
      }

      // Purge any unconfigured items from the relist queue so monster drops not in Auto-Sell are never listed
      if (typeof window.__pmIsAllowedAutoRelistItem === 'function') {
        const beforeLen = window.__pmAutoRelistAfterCancel.length;
        window.__pmAutoRelistAfterCancel = window.__pmAutoRelistAfterCancel.filter(entry => {
          if (!entry || !entry.normName) return false;
          const ok = window.__pmIsAllowedAutoRelistItem(entry.normName);
          if (!ok && window.__pmSniperProtectedItems) window.__pmSniperProtectedItems.delete(entry.normName);
          return ok;
        });
        if (window.__pmAutoRelistAfterCancel.length !== beforeLen && typeof window.__pmSaveAutoRelistState === 'function') {
          window.__pmSaveAutoRelistState();
        }
      }

      const cfg = window.__pmMarketGlobalSettings;
      if (!window.__pmAutoRelistAfterCancel.length) return { relistedCount: 0 };

      window.__pmRelistingCancelledNow = true;
      let relistedCount = 0;
      try {
        const awaitReply = ${AWAIT_REPLY_JS};
        let mine = window.__lastMarketMine;
        if (!mine || !Array.isArray(mine.active) || (Date.now() - (window.__lastMarketMineCheckTs || 0) > 8000)) {
          const fresh = await awaitReply(room, 'market_mine', () => {
            try { room.send('market', { op: 'mine' }); } catch (_) {}
          }, 2800);
          if (fresh && Array.isArray(fresh.active)) {
            mine = fresh;
            window.__lastMarketMine = fresh;
            window.__lastMarketMineCheckTs = Date.now();
          }
        }
        const activeList = (mine && Array.isArray(mine.active)) ? mine.active.slice() : [];
        const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
        const live = (typeof window.__getClientLiveState === 'function' ? window.__getClientLiveState() : null) || {};
        const hasPrem = Boolean(
          (Array.isArray(ch.buffs) && ch.buffs.some(b => b && b.skillId === 'ui:token')) ||
          (Array.isArray(live.buffs) && live.buffs.some(b => b && (b.skillId === 'ui:token' || b === 'ui:token')))
        );
        const activeLimit = hasPrem ? 20 : 5;
        const listHours = [12, 24, 48].includes(Number(cfg && cfg.durationHours)) ? Number(cfg.durationHours) : 12;

        const remainingQueue = [];
        for (const entry of window.__pmAutoRelistAfterCancel) {
          if (!entry || !entry.normName) continue;
          if (typeof window.__pmIsAllowedAutoRelistItem === 'function' && !window.__pmIsAllowedAutoRelistItem(entry.normName)) {
            if (window.__pmSniperProtectedItems) window.__pmSniperProtectedItems.delete(entry.normName);
            continue;
          }
          const nowTs = Date.now();
          if (nowTs - (Number(entry.queuedAt) || nowTs) > 6 * 3600 * 1000) continue;
          if ((window.__pmAutoRelistCooldownUntil[entry.normName] || 0) > nowTs) {
            remainingQueue.push(entry);
            continue;
          }

          const bag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
          const candidates = bag.filter(b => {
            if (!b || b.locked || b.equipped || b.bound || (b.raw && b.raw.bound)) return false;
            if (typeof window.isStashOnlyItem === 'function' && window.isStashOnlyItem(b.name)) return false;
            if (typeof window.shouldKeepGearByStatRule === 'function' && window.shouldKeepGearByStatRule(b)) return false;
            const bId = Number((b.raw && b.raw.itemId) ?? b.id) || 0;
            const bRef = Number(b.refine || (b.raw && b.raw.refine) || 0);
            const bNorm = String(b.name || '').trim().toLowerCase();
            if (entry.itemId > 0 && bId === entry.itemId && bRef === Number(entry.refine || 0)) return true;
            return bNorm === entry.normName && bRef === Number(entry.refine || 0);
          });

          if (!candidates.length) {
            if (nowTs - (Number(entry.queuedAt) || 0) < 90000) {
              remainingQueue.push(entry);
            } else if (window.__pmSniperProtectedItems) {
              window.__pmSniperProtectedItems.delete(entry.normName);
            }
            continue;
          }

          const sampleItem = candidates[0];
          const reserveGuild = (typeof window.getGuildDonationReserveQty === 'function') ? (Number(window.getGuildDonationReserveQty(sampleItem.name)) || 0) : 0;
          const reserveOre = (typeof window.getGearOreReserveQty === 'function') ? (Number(window.getGearOreReserveQty(sampleItem.name)) || 0) : 0;
          const reserveQty = Math.max(reserveGuild, reserveOre);
          const totalBagQty = candidates.reduce((s, x) => s + (Number(x.qty) || 1), 0);
          const sellableTotal = Math.max(0, totalBagQty - reserveQty);
          if (sellableTotal <= 0) {
            if (window.__pmSniperProtectedItems) window.__pmSniperProtectedItems.delete(entry.normName);
            continue;
          }

          const userRule = (window.__autoMarketSellConfig && Array.isArray(window.__autoMarketSellConfig.rules))
            ? window.__autoMarketSellConfig.rules.find(r => {
                if (!r || r.enabled === false) return false;
                const rid = String(r.id || '');
                if (rid.startsWith('rule_sniper_') || rid.startsWith('rule_relist_')) return false;
                return String(r.itemName || r.name || '').trim().toLowerCase() === entry.normName;
              })
            : null;
          const userMaxUnitPrice = (userRule && Number(userRule.maxUnitPrice) > 0)
            ? Math.max(0, Math.min(1000000000, Math.floor(Number(userRule.maxUnitPrice))))
            : 0;

          let unitPrice = 0;
          if (typeof window.fetchItemSmartSellPrice === 'function') {
            try {
              const smartRes = await window.fetchItemSmartSellPrice(sampleItem);
              unitPrice = Number((smartRes && typeof smartRes === 'object') ? smartRes.unitPrice : smartRes) || 0;
            } catch (_) {}
          }
          const rawSniperRef = window.__pmSniperFlippedItems && window.__pmSniperFlippedItems[entry.normName];
          const sniperRef = typeof rawSniperRef === 'object' && rawSniperRef ? (Number(rawSniperRef.unitPrice || rawSniperRef.price) || 0) : (Number(rawSniperRef) || 0);
          const sniperFloor = Number(window.__pmSniperMinFloorItems && window.__pmSniperMinFloorItems[entry.normName]) ||
            ((typeof rawSniperRef === 'object' && rawSniperRef) ? (Number(rawSniperRef.minFloorUnitPrice) || 0) : 0);
          const knownRef = (window.__pmKnownMyMarketItems && window.__pmKnownMyMarketItems[entry.normName] && Number(window.__pmKnownMyMarketItems[entry.normName].unitPrice)) || 0;
          if (sniperRef > 0 && unitPrice > sniperRef * 1.15) {
            unitPrice = Math.max(sniperRef, sniperFloor);
          }
          const fallbackUnit = sniperRef > 0 ? Math.max(sniperRef, sniperFloor) : Math.max(Number(entry.prevUnitPrice) || 0, knownRef, sniperFloor);
          if (!(unitPrice > 0) && fallbackUnit > 0) {
            unitPrice = fallbackUnit;
          }
          if (sniperFloor > 0 && unitPrice > 0 && unitPrice < sniperFloor) {
            unitPrice = sniperFloor;
          }
          if (userMaxUnitPrice > 0 && unitPrice > userMaxUnitPrice) {
            console.log('%c[PmheeAether Market] 🔒 จำกัดราคาตั้งขายกลับตามเพดาน ' + (sampleItem.name || entry.itemName) + ': ' + unitPrice.toLocaleString() + ' → ' + userMaxUnitPrice.toLocaleString() + ' z/ชิ้น', 'color: #f59e0b; font-weight: bold;');
            unitPrice = userMaxUnitPrice;
          }

          if (!(unitPrice > 0)) {
            window.__pmAutoRelistCooldownUntil[entry.normName] = Date.now() + 120000;
            remainingQueue.push(entry);
            continue;
          }

          const isSingle = /\\bcard\\b|\\bstone\\s*\\(|การ์ด|ศิลา/i.test(String(sampleItem.name || entry.itemName || '')) ||
            sampleItem.type === 'Equipment' || (sampleItem.raw && sampleItem.raw.type === 'Equipment');

          const activeSameCount = activeList.filter(
            a => a && String((a.item && a.item.name) || '').trim().toLowerCase() === entry.normName
          ).length;

          const isCardName = /\\bcard\\b|การ์ด/i.test(String(sampleItem.name || entry.itemName || ''));
          const isMinRule = Boolean(userRule && userRule.sellMode === 'min') || (isCardName && !(userRule && userRule.sellMode === 'all'));
          const maxConcurrent = isMinRule ? 1 : (isSingle ? 2 : (userRule ? 20 : 3));
          if (isMinRule && activeSameCount >= 1) {
            continue;
          }
          // If Sniper already manages this flipped item and at least 1 active batch is up, or if activeSameCount >= maxConcurrent,
          // do NOT post duplicate batches from the cancelled-relist queue (Sniper's 3b drip-restock handles remaining stock).
          if (!userRule && (activeSameCount >= maxConcurrent || (!isSingle && sniperRef > 0 && activeSameCount >= 1))) {
            continue;
          }

          const smartBatchCap = isSingle
            ? 1
            : (userRule
                ? (userRule.sellMode === 'min' ? Math.max(1, Number(userRule.minQty) || 1) : sellableTotal)
                : (sniperRef > 0
                    ? (unitPrice >= 20000 ? 10 : (unitPrice >= 8000 ? 25 : (unitPrice >= 1800 ? 50 : 100)))
                    : Math.max(1, Number(entry.qty) || sellableTotal)));

          const postsWanted = isMinRule
            ? (activeSameCount >= 1 ? 0 : 1)
            : (isSingle
                ? Math.min(Math.max(0, maxConcurrent - activeSameCount), sellableTotal)
                : 1);

          if (postsWanted <= 0) {
            continue;
          }

          const firstSlotQty = Math.min(Number(sampleItem.qty) || 1, sellableTotal, smartBatchCap);
          const estTotalValue = unitPrice * (isSingle ? 1 : firstSlotQty);
          if (!userRule && estTotalValue <= 50000 && (window.__pmSniperBlockCheapAutoSell || !entry.listingId)) {
            if (!window.__pmSniperKnownCheapItems) window.__pmSniperKnownCheapItems = new Set();
            window.__pmSniperKnownCheapItems.add(entry.normName);
            window.__pmAutoRelistCooldownUntil[entry.normName] = Date.now() + 1800000;
            continue;
          }

          // Ensure market slot is available (evict 1 cheap <= 50k item if needed on Sniper screen)
          if (activeList.length >= activeLimit) {
            if (window.__pmSniperBlockCheapAutoSell && estTotalValue > 50000) {
              const nowM = Date.now();
              const cheapIdx = activeList.findIndex(
                a => a && a.listingId && !(a.auctionEndsAt && Number(a.auctionEndsAt) > nowM) && Number(a.price) > 0 && Number(a.price) <= 50000
              );
              if (cheapIdx >= 0) {
                const ev = activeList[cheapIdx];
                const evNorm = String((ev.item && ev.item.name) || '').trim().toLowerCase();
                if (!window.__pmSniperEvictedItemNames) window.__pmSniperEvictedItemNames = new Set();
                if (evNorm) window.__pmSniperEvictedItemNames.add(evNorm);
                try { room.send('market', { op: 'cancel', listingId: Number(ev.listingId) }); } catch (_) {}
                await new Promise(r => setTimeout(r, 320));
                try { room.send('market', { op: 'collect_all' }); } catch (_) {}
                await new Promise(r => setTimeout(r, 450));
                activeList.splice(cheapIdx, 1);
              } else {
                remainingQueue.push(entry);
                continue;
              }
            } else {
              remainingQueue.push(entry);
              continue;
            }
          }

          let postedAnyForEntry = false;
          for (let pIdx = 0; pIdx < postsWanted; pIdx++) {
            if (activeList.length >= activeLimit) break;
            const freshBag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
            const matchingSlots = freshBag.filter(b => {
              if (!b || b.locked || b.equipped || b.bound || (b.raw && b.raw.bound)) return false;
              const bId = Number((b.raw && b.raw.itemId) ?? b.id) || 0;
              const bRef = Number(b.refine || (b.raw && b.raw.refine) || 0);
              const bNorm = String(b.name || '').trim().toLowerCase();
              if (entry.itemId > 0 && bId === entry.itemId && bRef === Number(entry.refine || 0)) return true;
              return bNorm === entry.normName && bRef === Number(entry.refine || 0);
            }).sort((a, b) => (Number(b.qty) || 1) - (Number(a.qty) || 1));
            const freshSlot = matchingSlots[0];
            if (!freshSlot) break;
            const beforeQty = Number(freshSlot.qty) || 1;
            const qtyThisPost = isSingle ? 1 : Math.min(beforeQty, sellableTotal, smartBatchCap);
            if (qtyThisPost <= 0) break;
            const priceThisPost = unitPrice * qtyThisPost;

            window.__pmExplicitHoursOnce = true;
            try {
              room.send('market', {
                op: 'list',
                slot: Number(freshSlot.slot),
                qty: qtyThisPost,
                price: priceThisPost,
                hours: listHours
              });
            } finally {
              window.__pmExplicitHoursOnce = false;
            }

            let postedOne = false;
            for (let w = 0; w < 8; w++) {
              await new Promise(r => setTimeout(r, 250));
              const checkBag = (typeof window.getBagItems === 'function') ? window.getBagItems() : [];
              const checkSlot = checkBag.find(x => Number(x.slot) === Number(freshSlot.slot));
              const leftQty = checkSlot ? (Number(checkSlot.qty) || 0) : 0;
              if (leftQty <= beforeQty - qtyThisPost) {
                postedOne = true;
                postedAnyForEntry = true;
                relistedCount += 1;
                activeList.push({
                  listingId: -Date.now(),
                  qty: qtyThisPost,
                  price: priceThisPost,
                  item: { name: freshSlot.name || entry.itemName }
                });
                console.log(
                  '%c[PmheeAether Market] ♻️ ตั้งขายกลับอัตโนมัติสำเร็จ: ' +
                  (freshSlot.name || entry.itemName) +
                  ' x' + qtyThisPost +
                  ' @ ' + unitPrice.toLocaleString() + ' z/ชิ้น (รวม ' + priceThisPost.toLocaleString() + ' z · ' + listHours + ' ชม.)',
                  'color: #10b981; font-weight: bold;'
                );
                break;
              }
            }
            if (!postedOne) break;
            if (pIdx + 1 < postsWanted) {
              await new Promise(r => setTimeout(r, 320));
            }
          }

          if (!postedAnyForEntry) {
            window.__pmAutoRelistCooldownUntil[entry.normName] = Date.now() + 60000;
            remainingQueue.push(entry);
          } else if (window.__pmSniperProtectedItems && !sniperRef) {
            window.__pmSniperProtectedItems.delete(entry.normName);
          }
        }

        window.__pmAutoRelistAfterCancel = remainingQueue;
        if (typeof window.__pmSaveAutoRelistState === 'function') window.__pmSaveAutoRelistState();

        if (relistedCount > 0) {
          await new Promise(r => setTimeout(r, 350));
          const afterMine = await awaitReply(room, 'market_mine', () => {
            try { room.send('market', { op: 'mine' }); } catch (_) {}
          }, 2800);
          if (afterMine && Array.isArray(afterMine.active)) {
            window.__lastMarketMine = afterMine;
            window.__myMarketActiveCount = afterMine.active.length;
            window.__lastMarketMineCheckTs = Date.now();
          }
        }
      } catch (_) {
      } finally {
        window.__pmRelistingCancelledNow = false;
      }
      return { relistedCount };
    };

    if (!window.__pmMarketGlobalTimer || window.__pmMarketGlobalTimerVer !== 9) {
      if (window.__pmMarketGlobalTimer) { try { clearInterval(window.__pmMarketGlobalTimer); } catch (_) {} }
      window.__pmMarketGlobalTimerVer = 9;
      setTimeout(() => {
        try {
          const rmInit = ${ROOM_JS};
          if (rmInit && typeof window.__pmProcessAutoRelistQueue === 'function') {
            window.__pmProcessAutoRelistQueue(rmInit).catch(() => {});
          }
        } catch (_) {}
      }, 2000);
      window.__pmMarketGlobalTimer = setInterval(async () => {
        try {
          const rm = ${ROOM_JS};
          if (rm && window.__pmHookMarketRoomSend) window.__pmHookMarketRoomSend(rm);
          const cfg = window.__pmMarketGlobalSettings;
          if (!cfg || !cfg.autoCancelEnabled || window.__pmAutoCancellingMarketNow) return;
          if (!rm || !rm.connection || !rm.connection.isOpen) return;
          const underH = Number(cfg.cancelUnderHours) || 6;
          const now = Date.now();
          let mine = window.__lastMarketMine;
          if (!mine || !Array.isArray(mine.active) || (now - (window.__lastMarketMineCheckTs || 0) > 60000)) {
            window.__lastMarketMineCheckTs = now;
            const awaitReply = ${AWAIT_REPLY_JS};
            const fresh = await awaitReply(rm, 'market_mine', () => {
              try { rm.send('market', { op: 'mine' }); } catch (_) {}
            }, 3000);
            if (fresh && Array.isArray(fresh.active)) {
              mine = fresh;
              window.__lastMarketMine = fresh;
              if (typeof window.__pmSyncKnownMarketItems === 'function') {
                try { window.__pmSyncKnownMarketItems(fresh); } catch (_) {}
              }
            }
          }
          const activeItems = (mine && Array.isArray(mine.active)) ? mine.active : [];
          const thresholdMs = underH * 3600000;
          const targets = activeItems.filter(e => {
            const lid = Number(e && (e.listingId ?? e.id));
            const exp = Number(e && e.expiresAt);
            return lid > 0 && exp > 0 && (exp - Date.now()) < thresholdMs;
          });
          if (targets.length > 0) {
            window.__pmAutoCancellingMarketNow = true;
            try {
              if (typeof window.__pmQueueCancelledForRelist === 'function') {
                window.__pmQueueCancelledForRelist(targets);
              }
              for (const t of targets) {
                const lid = Number(t.listingId ?? t.id);
                try { rm.send('market', { op: 'cancel', listingId: lid }); } catch (_) {}
                await new Promise(r => setTimeout(r, 260));
              }
              if (cfg.autoCollectAfterCancel !== false) {
                await new Promise(r => setTimeout(r, 420));
                try { rm.send('market', { op: 'collect_all' }); } catch (_) {}
              }
              await new Promise(r => setTimeout(r, 380));
              const awaitReply = ${AWAIT_REPLY_JS};
              const afterMine = await awaitReply(rm, 'market_mine', () => {
                try { rm.send('market', { op: 'mine' }); } catch (_) {}
              }, 3000);
              if (afterMine && Array.isArray(afterMine.active)) {
                window.__lastMarketMine = afterMine;
                window.__myMarketActiveCount = afterMine.active.length;
                if (typeof window.__pmSyncKnownMarketItems === 'function') {
                  try { window.__pmSyncKnownMarketItems(afterMine); } catch (_) {}
                }
              }
            } finally {
              window.__pmAutoCancellingMarketNow = false;
            }
          }
          if (typeof window.__pmProcessAutoRelistQueue === 'function') {
            await window.__pmProcessAutoRelistQueue(rm);
          }
          if (targets.length > 0 && typeof window.runAutoMarketSellCycle === 'function' && !window.__isAutoSellingNow) {
            try { window.runAutoMarketSellCycle(false); } catch (_) {}
          }
        } catch (_) {}
      }, 30000);
    }
  })()`;
}

function buildCancelUnderHoursProfileCode(underHours, autoCollect = true) {
  const safeHours = Math.max(1, Math.min(47, Number(underHours) || 6));
  const globalSettings = loadGlobalMarketSettings();
  return `(async () => {
    ${buildMarketGlobalRuntimeSnippet(globalSettings)};
    const room = ${ROOM_JS};
    if (!room || !room.connection?.isOpen) return { success: false, error: 'ไม่ได้เชื่อมต่อเกม' };
    const awaitReply = ${AWAIT_REPLY_JS};
    const icon = ${ICON_JS};
    let mine = await awaitReply(room, 'market_mine', () => {
      try { room.send('market', { op: 'mine' }); } catch (_) {}
    }, 3500);
    if (!mine && window.__lastMarketMine) mine = window.__lastMarketMine;
    if (!mine) return { success: false, error: 'เซิร์ฟเวอร์ตลาดไม่ตอบกลับ' };

    const thresholdMs = ${safeHours} * 3600000;
    const activeList = Array.isArray(mine.active) ? mine.active : [];
    const targets = activeList.filter(e => {
      const lid = Number(e && (e.listingId ?? e.id));
      const exp = Number(e && e.expiresAt);
      return lid > 0 && exp > 0 && (exp - Date.now()) < thresholdMs;
    });

    const cancelledItems = [];
    if (targets.length > 0) {
      window.__pmAutoCancellingMarketNow = true;
      try {
        if (typeof window.__pmQueueCancelledForRelist === 'function') {
          window.__pmQueueCancelledForRelist(targets);
        }
        for (const t of targets) {
          const lid = Number(t.listingId ?? t.id);
          cancelledItems.push({
            listingId: lid,
            name: (t.item && t.item.name) || 'Item',
            qty: Number(t.qty ?? (t.item && t.item.qty)) || 1,
            price: Number(t.price) || 0,
            expiresAt: Number(t.expiresAt) || 0
          });
          try { room.send('market', { op: 'cancel', listingId: lid }); } catch (_) {}
          await new Promise(r => setTimeout(r, 260));
        }
        if (${Boolean(autoCollect)}) {
          await new Promise(r => setTimeout(r, 450));
          try { room.send('market', { op: 'collect_all' }); } catch (_) {}
        }
        await new Promise(r => setTimeout(r, 420));
        const refreshed = await awaitReply(room, 'market_mine', () => {
          try { room.send('market', { op: 'mine' }); } catch (_) {}
        }, 3800);
        if (refreshed) mine = refreshed;
      } finally {
        window.__pmAutoCancellingMarketNow = false;
      }
      if (${Boolean(autoCollect)}) {
        setTimeout(() => {
          if (typeof window.__pmProcessAutoRelistQueue === 'function') {
            window.__pmProcessAutoRelistQueue(room).catch(() => {});
          }
          if (typeof window.runAutoMarketSellCycle === 'function' && !window.__isAutoSellingNow) {
            try { window.runAutoMarketSellCycle(false); } catch (_) {}
          }
        }, 350);
      }
    }

    const enrich = list => (Array.isArray(list) ? list : []).map(entry => {
      if (entry && entry.item) {
        entry.item.icon = entry.item.icon || icon(entry.item, entry.item.name);
      }
      if (entry && entry.id === undefined) {
        if (entry.listingId !== undefined) entry.id = entry.listingId;
        else if (entry.deliveryId !== undefined) entry.id = entry.deliveryId;
      }
      return entry;
    });
    const cancelledIdSet = new Set(cancelledItems.map(x => Number(x.listingId)));
    const active = enrich(mine.active).filter(e => !cancelledIdSet.has(Number(e && (e.listingId ?? e.id))));
    const closed = enrich(mine.closed);
    const deliveries = ${Boolean(autoCollect)} && cancelledItems.length > 0 ? enrich(mine.deliveries).filter(e => Boolean(e && e.held)) : enrich(mine.deliveries);
    window.__lastMarketMine = { active, closed, deliveries };
    window.__myMarketActiveCount = active.length;
    const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
    const premium = Array.isArray(ch.buffs) && ch.buffs.some(b => b && b.skillId === 'ui:token');
    const zeny = (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : 0);
    const activeLimit = premium ? 20 : 5;
    return {
      success: true,
      cancelledCount: cancelledItems.length,
      cancelledItems,
      active,
      closed,
      deliveries,
      activeLimit,
      premium,
      zeny
    };
  })()`;
}

function buildCancelMatchedProfileCode({ query = '', mode = 'search', explicitIds = [], profileName = '', removeFromAutoSell = false, autoCollect = true }) {
  const safeQuery = String(query || '').trim().toLowerCase();
  const safeMode = mode === 'unconfigured' ? 'unconfigured' : 'search';
  const safeExplicitIds = (Array.isArray(explicitIds) ? explicitIds : []).map(x => Number(x)).filter(x => x > 0);
  const globalSettings = loadGlobalMarketSettings();
  return `(async () => {
    ${buildMarketGlobalRuntimeSnippet(globalSettings)};
    const room = ${ROOM_JS};
    const q = ${JSON.stringify(safeQuery)};
    const mode = ${JSON.stringify(safeMode)};
    const explicitSet = new Set(${JSON.stringify(safeExplicitIds)});
    const profNameLower = ${JSON.stringify(String(profileName || '').trim().toLowerCase())};
    const removeAs = ${Boolean(removeFromAutoSell)};

    let removedRulesCount = 0;
    if (removeAs && q && window.__autoMarketSellConfig && Array.isArray(window.__autoMarketSellConfig.rules)) {
      const beforeLen = window.__autoMarketSellConfig.rules.length;
      window.__autoMarketSellConfig.rules = window.__autoMarketSellConfig.rules.filter(r => {
        if (!r) return false;
        const nm = String(r.itemName || r.name || '').trim().toLowerCase();
        return !nm.includes(q);
      });
      removedRulesCount = Math.max(0, beforeLen - window.__autoMarketSellConfig.rules.length);
      if (removedRulesCount > 0) {
        try {
          const pid = window.__pmProfileId;
          const rawStr = JSON.stringify(window.__autoMarketSellConfig);
          localStorage.setItem('pelican_auto_market_sell_cfg', rawStr);
          if (pid) localStorage.setItem('pelican_' + pid + '__auto_market_sell_cfg', rawStr);
        } catch (_) {}
      }
    }

    if (!room || !room.connection?.isOpen) {
      return { success: false, error: 'ไม่ได้เชื่อมต่อเกม', removedRulesCount };
    }
    const awaitReply = ${AWAIT_REPLY_JS};
    const icon = ${ICON_JS};
    let mine = await awaitReply(room, 'market_mine', () => {
      try { room.send('market', { op: 'mine' }); } catch (_) {}
    }, 3500);
    if (!mine && window.__lastMarketMine) mine = window.__lastMarketMine;
    if (!mine) return { success: false, error: 'เซิร์ฟเวอร์ตลาดไม่ตอบกลับ', removedRulesCount };

    const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
    const charNameLower = String((window.__botState && window.__botState.charName) || ch.name || '').trim().toLowerCase();
    const activeList = Array.isArray(mine.active) ? mine.active : [];

    const targets = activeList.filter(e => {
      const lid = Number(e && (e.listingId ?? e.id));
      if (!(lid > 0)) return false;
      if (explicitSet.has(lid)) return true;
      const it = (e && e.item) || e || {};
      const rawName = String(it.name || e.name || '').trim();
      const normName = rawName.toLowerCase();
      const dispName = (it.refine ? '+' + it.refine + ' ' : '') + rawName;
      const dispLower = dispName.toLowerCase();
      if (mode === 'unconfigured') {
        if (typeof window.__pmIsAllowedAutoRelistItem === 'function') {
          return !window.__pmIsAllowedAutoRelistItem(normName);
        }
        return false;
      }
      if (!q) return false;
      return dispLower.includes(q) || normName.includes(q) || charNameLower.includes(q) || profNameLower.includes(q);
    });

    if (!(window.__pmSeenCancelledClosedIds instanceof Set)) window.__pmSeenCancelledClosedIds = new Set();
    if (!window.__autoSellRuleBackoffUntil) window.__autoSellRuleBackoffUntil = {};
    if (!window.__pmSniperEvictedItemNames) window.__pmSniperEvictedItemNames = new Set();

    const cancelledItems = [];
    let lockedAuctionCount = 0;
    if (targets.length > 0) {
      window.__pmAutoCancellingMarketNow = true;
      try {
        for (const t of targets) {
          const lid = Number(t.listingId ?? t.id);
          const it = (t && t.item) || t || {};
          const itemName = String(it.name || t.name || 'Item').trim();
          const normName = itemName.toLowerCase();
          window.__pmSeenCancelledClosedIds.add(lid);
          if (normName) {
            window.__autoSellRuleBackoffUntil[normName] = Date.now() + 30 * 60 * 1000;
            window.__pmSniperEvictedItemNames.add(normName);
            if (Array.isArray(window.__pmAutoRelistAfterCancel)) {
              window.__pmAutoRelistAfterCancel = window.__pmAutoRelistAfterCancel.filter(x => String(x && x.normName || '').toLowerCase() !== normName && Number(x && x.listingId) !== lid);
            }
            if (window.__pmKnownMyMarketItems && typeof window.__pmKnownMyMarketItems === 'object') {
              delete window.__pmKnownMyMarketItems[normName];
            }
            if (window.__pmSniperProtectedItems instanceof Set) {
              window.__pmSniperProtectedItems.delete(normName);
            }
          }
          cancelledItems.push({
            listingId: lid,
            name: itemName,
            qty: Number(t.qty ?? it.qty) || 1,
            price: Number(t.price) || 0,
            auctionEndsAt: Number(t.auctionEndsAt) || 0
          });
          try { room.send('market', { op: 'cancel', listingId: lid }); } catch (_) {}
          await new Promise(r => setTimeout(r, 260));
        }
        if (${Boolean(autoCollect)}) {
          await new Promise(r => setTimeout(r, 450));
          try { room.send('market', { op: 'collect_all' }); } catch (_) {}
        }
        await new Promise(r => setTimeout(r, 450));
        const refreshed = await awaitReply(room, 'market_mine', () => {
          try { room.send('market', { op: 'mine' }); } catch (_) {}
        }, 3800);
        if (refreshed) {
          mine = refreshed;
          if (Array.isArray(refreshed.closed)) {
            for (const c of refreshed.closed) {
              const cid = Number(c && (c.listingId ?? c.id));
              if (cid > 0) window.__pmSeenCancelledClosedIds.add(cid);
            }
          }
        }
        if (typeof window.__pmSaveAutoRelistState === 'function') {
          try { window.__pmSaveAutoRelistState(); } catch (_) {}
        }
      } finally {
        window.__pmAutoCancellingMarketNow = false;
      }
    }

    const enrich = list => (Array.isArray(list) ? list : []).map(entry => {
      if (entry && entry.item) {
        entry.item.icon = entry.item.icon || icon(entry.item, entry.item.name);
      }
      if (entry && entry.id === undefined) {
        if (entry.listingId !== undefined) entry.id = entry.listingId;
        else if (entry.deliveryId !== undefined) entry.id = entry.deliveryId;
      }
      return entry;
    });
    const stillActiveIds = new Set((Array.isArray(mine.active) ? mine.active : []).map(e => Number(e && (e.listingId ?? e.id))));
    const actuallyCancelled = [];
    for (const ci of cancelledItems) {
      if (stillActiveIds.has(Number(ci.listingId)) && Number(ci.auctionEndsAt) > Date.now()) {
        lockedAuctionCount++;
      } else {
        actuallyCancelled.push(ci);
      }
    }
    const actuallyCancelledSet = new Set(actuallyCancelled.map(x => Number(x.listingId)));
    const active = enrich(mine.active).filter(e => !actuallyCancelledSet.has(Number(e && (e.listingId ?? e.id))));
    const closed = enrich(mine.closed);
    const deliveries = ${Boolean(autoCollect)} && actuallyCancelled.length > 0 ? enrich(mine.deliveries).filter(e => Boolean(e && e.held)) : enrich(mine.deliveries);
    window.__lastMarketMine = { active, closed, deliveries };
    window.__myMarketActiveCount = active.length;
    const premium = Array.isArray(ch.buffs) && ch.buffs.some(b => b && b.skillId === 'ui:token');
    const zeny = (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : 0);
    const activeLimit = premium ? 20 : 5;
    return {
      success: true,
      cancelledCount: actuallyCancelled.length,
      cancelledItems: actuallyCancelled,
      lockedAuctionCount,
      removedRulesCount,
      active,
      closed,
      deliveries,
      activeLimit,
      premium,
      zeny
    };
  })()`;
}

function buildOverviewProfileCode(fetchMine = true) {
  const globalSettings = loadGlobalMarketSettings();
  return `(async () => {
    ${buildMarketGlobalRuntimeSnippet(globalSettings)};
    const room = ${ROOM_JS};
    const awaitReply = ${AWAIT_REPLY_JS};
    const icon = ${ICON_JS};
    const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
    const premium = Array.isArray(ch.buffs) && ch.buffs.some(b => b && b.skillId === 'ui:token');
    const zeny = (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : 0);
    const activeLimit = premium ? 20 : 5;
    let mine = window.__lastMarketMine || null;
    let fetchedMine = false;
    if (${Boolean(fetchMine)} && room && room.connection?.isOpen) {
      const fresh = await awaitReply(room, 'market_mine', () => {
        try { room.send('market', { op: 'mine' }); } catch (_) {}
      }, 3200);
      if (fresh) {
        mine = fresh;
        window.__lastMarketMine = fresh;
        window.__lastMarketMineCheckTs = Date.now();
        fetchedMine = true;
      }
    }
    let autoCancelledCount = 0;
    const gs = window.__pmMarketGlobalSettings;
    if (gs && gs.autoCancelEnabled && room && room.connection?.isOpen && mine && Array.isArray(mine.active) && !window.__pmAutoCancellingMarketNow) {
      const thresholdMs = (Number(gs.cancelUnderHours) || 6) * 3600000;
      const underTargets = mine.active.filter(e => {
        const lid = Number(e && (e.listingId ?? e.id));
        const exp = Number(e && e.expiresAt);
        return lid > 0 && exp > 0 && (exp - Date.now()) < thresholdMs;
      });
      if (underTargets.length > 0) {
        window.__pmAutoCancellingMarketNow = true;
        try {
          if (typeof window.__pmQueueCancelledForRelist === 'function') {
            window.__pmQueueCancelledForRelist(underTargets);
          }
          const cancelledIds = new Set();
          for (const t of underTargets) {
            const lid = Number(t.listingId ?? t.id);
            cancelledIds.add(lid);
            try { room.send('market', { op: 'cancel', listingId: lid }); } catch (_) {}
            autoCancelledCount++;
            await new Promise(r => setTimeout(r, 240));
          }
          if (gs.autoCollectAfterCancel !== false) {
            await new Promise(r => setTimeout(r, 420));
            try { room.send('market', { op: 'collect_all' }); } catch (_) {}
          }
          await new Promise(r => setTimeout(r, 380));
          const afterMine = await awaitReply(room, 'market_mine', () => {
            try { room.send('market', { op: 'mine' }); } catch (_) {}
          }, 3200);
          if (afterMine) {
            afterMine.active = (Array.isArray(afterMine.active) ? afterMine.active : []).filter(e => !cancelledIds.has(Number(e && (e.listingId ?? e.id))));
            mine = afterMine;
          } else {
            mine.active = mine.active.filter(e => !cancelledIds.has(Number(e && (e.listingId ?? e.id))));
          }
          window.__lastMarketMine = mine;
          fetchedMine = true;
        } finally {
          window.__pmAutoCancellingMarketNow = false;
        }
      }
    }
    if (gs && gs.autoCancelEnabled && room && room.connection?.isOpen) {
      setTimeout(() => {
        if (typeof window.__pmProcessAutoRelistQueue === 'function') {
          window.__pmProcessAutoRelistQueue(room).catch(() => {});
        }
      }, 300);
    }
    const enrich = list => (Array.isArray(list) ? list : []).map(entry => {
      if (entry && entry.item) {
        entry.item.icon = entry.item.icon || icon(entry.item, entry.item.name);
      }
      if (entry && entry.id === undefined) {
        if (entry.listingId !== undefined) entry.id = entry.listingId;
        else if (entry.deliveryId !== undefined) entry.id = entry.deliveryId;
      }
      return entry;
    });
    const active = mine ? enrich(mine.active) : null;
    const closed = mine ? enrich(mine.closed) : null;
    const deliveries = mine ? enrich(mine.deliveries) : null;
    if (Array.isArray(active)) window.__myMarketActiveCount = active.length;
    const autoSell = (${buildAutoSellReadCode()});
    const inv = window.__latestInventory || {};
    const curMap = (typeof window.getCurrentMapName === 'function' ? window.getCurrentMapName() : '') || (room && room.state && room.state.mapId) || '';
    return {
      success: true,
      charName: ch.name || window.__myCharName || '',
      job: ch.job || ch.classId || '',
      baseLv: Number(ch.level ?? ch.baseLv) || 0,
      jobLv: Number(ch.jobLevel ?? ch.jobLv) || 0,
      currentMap: String(curMap || ''),
      zeny,
      premium,
      activeLimit,
      weight: Number(inv.weight ?? ch.weight) || 0,
      weightLimit: Number(inv.weightLimit ?? ch.maxWeight) || 0,
      isBotRunning: Boolean(window.__isBotRunning),
      hasMine: Boolean(mine),
      fetchedMine,
      autoCancelledCount,
      active,
      closed,
      deliveries,
      autoSell
    };
  })()`;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
    }
  });
  await Promise.all(runners);
  return results;
}

async function querySingleProfileOverview(p, evalProfilePort, forceRefresh = false) {
  const storedAs = loadProfileAutoSellStore(p.id);
  const cached = overviewMarketCache.get(p.id) || null;
  const liveSt = p.liveState || {};
  const base = {
    id: p.id,
    name: p.name || p.id,
    charName: liveSt.charName || p.lastCharName || '',
    job: liveSt.job || p.lastJob || '',
    baseLv: Number(liveSt.baseLv || p.lastBaseLv) || 0,
    jobLv: Number(liveSt.jobLv || p.lastJobLv) || 0,
    currentMap: liveSt.currentMap || p.targetMap || '',
    online: Boolean(p.debugPort),
    isBotRunning: Boolean(liveSt.isBotRunning),
    zeny: Number(liveSt.zeny ?? p.lastZeny ?? (cached && cached.zeny)) || 0,
    premium: Boolean(cached && cached.premium),
    activeLimit: (cached && cached.activeLimit) || 5,
    weight: Number(liveSt.weight) || 0,
    weightLimit: Number(liveSt.weightLimit) || 0,
    active: (cached && Array.isArray(cached.active)) ? cached.active : [],
    closed: (cached && Array.isArray(cached.closed)) ? cached.closed : [],
    deliveries: (cached && Array.isArray(cached.deliveries)) ? cached.deliveries : [],
    mineUpdatedAt: (cached && cached.updatedAt) || 0,
    autoSell: {
      enabled: Boolean(storedAs.enabled),
      priceStrategy: storedAs.priceStrategy || 'median',
      rules: Array.isArray(storedAs.rules) ? storedAs.rules : [],
      ruleStates: {},
      readyCount: 0,
      bagTradableCount: 0,
      bagItemsSummary: []
    }
  };

  if (!p.debugPort) return base;

  const needMineFetch = forceRefresh || !cached || (Date.now() - cached.updatedAt > 18000);
  try {
    const r = await evalProfilePort(p.debugPort, buildOverviewProfileCode(needMineFetch), needMineFetch ? 4800 : 2800);
    const d = r && r.result && r.result.success ? r.result : null;
    if (!d) return base;

    const useFreshMine = Boolean(d.fetchedMine) || (!cached && Array.isArray(d.active));
    const active = useFreshMine && Array.isArray(d.active) ? d.active : base.active;
    const closed = useFreshMine && Array.isArray(d.closed) ? d.closed : base.closed;
    const deliveries = useFreshMine && Array.isArray(d.deliveries) ? d.deliveries : base.deliveries;
    const activeLimit = Number(d.activeLimit) || (d.premium ? 20 : 5);
    const nowTs = useFreshMine ? Date.now() : base.mineUpdatedAt;

    if (useFreshMine && Array.isArray(d.active)) {
      overviewMarketCache.set(p.id, {
        updatedAt: nowTs,
        active,
        closed,
        deliveries,
        activeLimit,
        premium: Boolean(d.premium),
        zeny: Number(d.zeny) || 0
      });
    }

    let asInfo = base.autoSell;
    if (d.autoSell && d.autoSell.config) {
      const liveRules = Array.isArray(d.autoSell.config.rules) ? d.autoSell.config.rules : [];
      const storedRules = Array.isArray(storedAs.rules) ? storedAs.rules : [];
      let effectiveCfg = d.autoSell.config;
      if (liveRules.length === 0 && storedRules.length > 0 && !d.autoSell.userClearedAt) {
        effectiveCfg = Object.assign({}, storedAs, {
          durationHours: Number(d.autoSell.config.durationHours) || storedAs.durationHours || loadGlobalMarketSettings().durationHours || 24
        });
        evalProfilePort(p.debugPort, buildAutoSellSaveCode(effectiveCfg, { allowEmptyOverwrite: false }), 3500).catch(() => {});
      } else if (liveRules.length > 0 || d.autoSell.userClearedAt) {
        effectiveCfg = saveProfileAutoSellStore(p.id, d.autoSell.config, {
          allowEmptyOverwrite: Boolean(d.autoSell.userClearedAt)
        });
      }
      const rs = d.autoSell.ruleStates || {};
      const rules = Array.isArray(effectiveCfg.rules) ? effectiveCfg.rules : [];
      const readyCount = rules.filter(ru => ru && ru.enabled !== false && rs[ru.id] && rs[ru.id].ready).length;
      const bagSummary = Array.isArray(d.autoSell.bagItemsSummary) ? d.autoSell.bagItemsSummary : [];
      asInfo = {
        enabled: Boolean(effectiveCfg.enabled),
        priceStrategy: effectiveCfg.priceStrategy || 'median',
        durationHours: Number(effectiveCfg.durationHours) || loadGlobalMarketSettings().durationHours || 24,
        rules,
        ruleStates: rs,
        readyCount,
        bagTradableCount: bagSummary.reduce((s, x) => s + (Number(x.qty) || 0), 0),
        bagItemsSummary: bagSummary.slice(0, 12)
      };
    }

    return {
      id: p.id,
      name: p.name || p.id,
      charName: d.charName || base.charName,
      job: d.job || base.job,
      baseLv: Number(d.baseLv) || base.baseLv,
      jobLv: Number(d.jobLv) || base.jobLv,
      currentMap: d.currentMap || base.currentMap,
      online: true,
      isBotRunning: Boolean(d.isBotRunning),
      zeny: typeof d.zeny === 'number' ? d.zeny : base.zeny,
      premium: Boolean(d.premium),
      activeLimit,
      weight: Number(d.weight) || base.weight,
      weightLimit: Number(d.weightLimit) || base.weightLimit,
      active,
      closed: closed.slice(0, 15),
      deliveries,
      mineUpdatedAt: nowTs,
      autoCancelledCount: Number(d.autoCancelledCount) || 0,
      autoSell: asInfo
    };
  } catch (_) {
    return base;
  }
}

let krathongRuntimeSyncTimer = null;
let krathongRuntimeSyncRunning = false;
function ensureKrathongRuntimeBackgroundSync(loadProfiles, evalProfilePort) {
  if (krathongRuntimeSyncTimer || typeof loadProfiles !== 'function' || typeof evalProfilePort !== 'function') return;
  const runSync = async () => {
    if (krathongRuntimeSyncRunning) return;
    krathongRuntimeSyncRunning = true;
    try {
      const profiles = loadProfiles() || [];
      for (let i = 0; i < profiles.length; i++) {
        const p = profiles[i];
        if (!p || !p.debugPort) continue;
        try {
          const checkRes = await evalProfilePort(p.debugPort, `({ ver: window.__pmHalloweenLoopVer, slot: window.__pmKrathongSlotIndex })`, 1500);
          const cur = checkRes && checkRes.result;
          if (!cur || cur.ver !== KRATHONG_LOOP_VER || cur.slot !== i) {
            await evalProfilePort(p.debugPort, buildHalloweenReadCode(i, profiles.length), 2800);
          }
        } catch (_) {}
      }
    } catch (_) {
    } finally {
      krathongRuntimeSyncRunning = false;
    }
  };
  setTimeout(runSync, 2500);
  krathongRuntimeSyncTimer = setInterval(runSync, 45000);
  if (typeof krathongRuntimeSyncTimer.unref === 'function') krathongRuntimeSyncTimer.unref();
}

async function handleInventoryMarketRoute(req, res, pathname, ctx) {
  const { loadProfiles, evalProfilePort, sendJSON } = ctx;
  ensureKrathongRuntimeBackgroundSync(loadProfiles, evalProfilePort);

  // Global Market Overview endpoint across all profiles (/api/market/overview)
  if (pathname === '/api/market/overview') {
    const profiles = loadProfiles() || [];
    const urlObj = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET') {
      const forceRefresh = urlObj.searchParams.get('refresh') === '1';
      const singleId = urlObj.searchParams.get('profileId') || '';
      const targetList = singleId ? profiles.filter(p => p && p.id === singleId) : profiles;
      const clients = await runWithConcurrency(targetList, 6, p =>
        querySingleProfileOverview(p, evalProfilePort, forceRefresh || Boolean(singleId))
      );
      sendJSON({
        success: true,
        timestamp: Date.now(),
        globalSettings: loadGlobalMarketSettings(),
        clients
      });
      return true;
    }

    if (req.method === 'POST') {
      const payload = await readBody(req);
      if (!payload) {
        sendJSON({ success: false, error: 'Invalid JSON' }, 400);
        return true;
      }
      const op = payload.op || '';
      const pid = String(payload.profileId || '').trim();

      if (op === 'set_global_settings') {
        const prevSettings = loadGlobalMarketSettings();
        const nextSettings = saveGlobalMarketSettings({
          durationHours: payload.durationHours !== undefined ? payload.durationHours : prevSettings.durationHours,
          autoCancelEnabled: payload.autoCancelEnabled !== undefined ? payload.autoCancelEnabled : prevSettings.autoCancelEnabled,
          cancelUnderHours: payload.cancelUnderHours !== undefined ? payload.cancelUnderHours : prevSettings.cancelUnderHours,
          autoCollectAfterCancel: payload.autoCollectAfterCancel !== undefined ? payload.autoCollectAfterCancel : prevSettings.autoCollectAfterCancel
        });

        // Also update stored per-profile Auto-Sell configs so offline & future clients inherit durationHours
        try {
          const allAs = loadAllAutoSellStore();
          for (const k of Object.keys(allAs)) {
            if (allAs[k] && typeof allAs[k] === 'object') {
              allAs[k].durationHours = nextSettings.durationHours;
            }
          }
          fs.mkdirSync(path.dirname(AUTOSELL_STORE_PATH), { recursive: true });
          fs.writeFileSync(AUTOSELL_STORE_PATH, JSON.stringify(allAs, null, 2), 'utf8');
        } catch (_) {}

        const onlineProfiles = profiles.filter(p => p && p.debugPort);
        const runtimeCode = buildMarketGlobalRuntimeSnippet(nextSettings);
        await runWithConcurrency(onlineProfiles, 6, async (p) => {
          try {
            const existing = loadProfileAutoSellStore(p.id);
            if (existing && Array.isArray(existing.rules) && existing.rules.length > 0) {
              saveProfileAutoSellStore(p.id, Object.assign({}, existing, {
                durationHours: nextSettings.durationHours
              }), { allowEmptyOverwrite: false });
            }
            await evalProfilePort(p.debugPort, runtimeCode, 3000);
          } catch (_) {}
        });

        const shouldForceMine = Boolean(nextSettings.autoCancelEnabled);
        const clients = await runWithConcurrency(profiles, 6, p =>
          querySingleProfileOverview(p, evalProfilePort, shouldForceMine)
        );
        const autoCancelledTotal = clients.reduce((s, c) => s + (Number(c && c.autoCancelledCount) || 0), 0);
        sendJSON({
          success: true,
          globalSettings: nextSettings,
          appliedClientsCount: onlineProfiles.length,
          autoCancelledTotal,
          clients
        });
        return true;
      }

      if (op === 'cancel_under_hours') {
        const curGs = loadGlobalMarketSettings();
        const rawHours = payload.underHours !== undefined ? Number(payload.underHours) : curGs.cancelUnderHours;
        const underHours = Number.isFinite(rawHours) && rawHours >= 1 && rawHours <= 47
          ? Math.round(rawHours * 10) / 10
          : (curGs.cancelUnderHours || 6);
        const globalSettings = saveGlobalMarketSettings({ cancelUnderHours: underHours });
        const targets = (pid && pid !== 'all')
          ? profiles.filter(p => p && p.id === pid && p.debugPort)
          : profiles.filter(p => p && p.debugPort);
        if (targets.length === 0) {
          sendJSON({ success: false, error: 'ไม่มีจอที่ออนไลน์อยู่' }, 400);
          return true;
        }
        const cancelCode = buildCancelUnderHoursProfileCode(underHours, globalSettings.autoCollectAfterCancel !== false);
        let totalCancelled = 0;
        let affectedProfilesCount = 0;
        const cancelledDetails = [];
        await runWithConcurrency(targets, 5, async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, cancelCode, 12000);
            const resObj = r && r.result;
            if (resObj && resObj.success) {
              const cnt = Number(resObj.cancelledCount) || 0;
              if (cnt > 0) {
                totalCancelled += cnt;
                affectedProfilesCount++;
                cancelledDetails.push({
                  profileId: p.id,
                  name: p.name || p.id,
                  count: cnt,
                  items: Array.isArray(resObj.cancelledItems) ? resObj.cancelledItems : []
                });
              }
              overviewMarketCache.set(p.id, {
                updatedAt: Date.now(),
                active: Array.isArray(resObj.active) ? resObj.active : [],
                closed: Array.isArray(resObj.closed) ? resObj.closed : [],
                deliveries: Array.isArray(resObj.deliveries) ? resObj.deliveries : [],
                activeLimit: Number(resObj.activeLimit) || (resObj.premium ? 20 : 5),
                premium: Boolean(resObj.premium),
                zeny: Number(resObj.zeny) || 0
              });
            }
          } catch (_) {}
        });
        const clients = await runWithConcurrency(profiles, 6, p =>
          querySingleProfileOverview(p, evalProfilePort, false)
        );
        sendJSON({
          success: true,
          underHours,
          cancelledCount: totalCancelled,
          affectedProfilesCount,
          cancelledDetails,
          globalSettings,
          clients
        });
        return true;
      }

      if (op === 'cancel_matched_listings') {
        const query = String(payload.query || '').trim().toLowerCase();
        const mode = payload.mode === 'unconfigured' ? 'unconfigured' : 'search';
        const removeFromAutoSell = Boolean(payload.removeFromAutoSell);
        const autoCollect = payload.autoCollect !== false;
        const listingIdsByProfile = (payload.listingIdsByProfile && typeof payload.listingIdsByProfile === 'object')
          ? payload.listingIdsByProfile
          : {};

        if (mode === 'search' && !query && Object.keys(listingIdsByProfile).length === 0) {
          sendJSON({ success: false, error: 'กรุณาระบุคำค้นหาหรือรายการที่ต้องการยกเลิก' }, 400);
          return true;
        }

        // If removeFromAutoSell is requested, also update stored Auto-Sell configs on disk for all profiles (including offline)
        let removedRulesTotal = 0;
        if (removeFromAutoSell && query) {
          for (const p of profiles) {
            if (!p || !p.id) continue;
            try {
              const existing = loadProfileAutoSellStore(p.id);
              if (existing && Array.isArray(existing.rules) && existing.rules.length > 0) {
                const beforeLen = existing.rules.length;
                const filteredRules = existing.rules.filter(r => {
                  if (!r) return false;
                  const nm = String(r.itemName || r.name || '').trim().toLowerCase();
                  return !nm.includes(query);
                });
                if (filteredRules.length !== beforeLen) {
                  removedRulesTotal += (beforeLen - filteredRules.length);
                  saveProfileAutoSellStore(p.id, Object.assign({}, existing, { rules: filteredRules }), { allowEmptyOverwrite: true });
                }
              }
            } catch (_) {}
          }
        }

        const targets = (pid && pid !== 'all')
          ? profiles.filter(p => p && p.id === pid && p.debugPort)
          : profiles.filter(p => p && p.debugPort);

        let totalCancelled = 0;
        let affectedProfilesCount = 0;
        let totalLockedAuction = 0;
        const cancelledDetails = [];

        await runWithConcurrency(targets, 5, async (p) => {
          try {
            const explicitIds = Array.isArray(listingIdsByProfile[p.id]) ? listingIdsByProfile[p.id] : [];
            const cancelCode = buildCancelMatchedProfileCode({
              query,
              mode,
              explicitIds,
              profileName: p.name || p.id,
              removeFromAutoSell,
              autoCollect
            });
            const r = await evalProfilePort(p.debugPort, cancelCode, 15000);
            const resObj = r && r.result;
            if (resObj && resObj.success) {
              const cnt = Number(resObj.cancelledCount) || 0;
              totalLockedAuction += Number(resObj.lockedAuctionCount) || 0;
              if (cnt > 0) {
                totalCancelled += cnt;
                affectedProfilesCount++;
                cancelledDetails.push({
                  profileId: p.id,
                  name: p.name || p.id,
                  count: cnt,
                  items: Array.isArray(resObj.cancelledItems) ? resObj.cancelledItems : []
                });
              }
              overviewMarketCache.set(p.id, {
                updatedAt: Date.now(),
                active: Array.isArray(resObj.active) ? resObj.active : [],
                closed: Array.isArray(resObj.closed) ? resObj.closed : [],
                deliveries: Array.isArray(resObj.deliveries) ? resObj.deliveries : [],
                activeLimit: Number(resObj.activeLimit) || (resObj.premium ? 20 : 5),
                premium: Boolean(resObj.premium),
                zeny: Number(resObj.zeny) || 0
              });
            }
          } catch (_) {}
        });

        const clients = await runWithConcurrency(profiles, 6, p =>
          querySingleProfileOverview(p, evalProfilePort, false)
        );
        sendJSON({
          success: true,
          query,
          mode,
          cancelledCount: totalCancelled,
          affectedProfilesCount,
          lockedAuctionCount: totalLockedAuction,
          removedRulesTotal,
          cancelledDetails,
          clients
        });
        return true;
      }

      if (op === 'cancel' || op === 'collect' || op === 'collect_profile') {
        const profile = profiles.find(p => p && p.id === pid);
        if (!profile) {
          sendJSON({ success: false, error: 'ไม่พบโปรไฟล์ที่ระบุ' }, 404);
          return true;
        }
        if (!profile.debugPort) {
          sendJSON({ success: false, error: 'จอนี้ออฟไลน์อยู่ ไม่สามารถสั่งงานตลาดได้' }, 400);
          return true;
        }
        const marketOp = op === 'collect_profile' ? 'collect_all' : op;
        const built = buildMarketCode({
          op: marketOp,
          listingId: payload.listingId,
          deliveryId: payload.deliveryId
        });
        if (built.error) {
          sendJSON({ success: false, error: built.error }, 400);
          return true;
        }
        const r = await evalProfilePort(profile.debugPort, built.code, built.timeout || 7000);
        const resObj = r && r.result ? r.result : { success: false, error: r?.error || 'สั่งงานตลาดไม่สำเร็จ' };
        if (resObj && resObj.success) {
          overviewMarketCache.set(profile.id, {
            updatedAt: Date.now(),
            active: Array.isArray(resObj.active) ? resObj.active : [],
            closed: Array.isArray(resObj.closed) ? resObj.closed : [],
            deliveries: Array.isArray(resObj.deliveries) ? resObj.deliveries : [],
            activeLimit: Number(resObj.activeLimit) || (resObj.premium ? 20 : 5),
            premium: Boolean(resObj.premium),
            zeny: Number(resObj.zeny) || 0
          });
        }
        const updatedClient = await querySingleProfileOverview(profile, evalProfilePort, false);
        sendJSON(Object.assign({}, resObj, { client: updatedClient }));
        return true;
      }

      if (op === 'collect_all_profiles') {
        const onlineProfiles = profiles.filter(p => p && p.debugPort);
        if (onlineProfiles.length === 0) {
          sendJSON({ success: false, error: 'ไม่มีจอที่ออนไลน์อยู่' }, 400);
          return true;
        }
        const built = buildMarketCode({ op: 'collect_all' });
        let claimedCount = 0;
        await runWithConcurrency(onlineProfiles, 6, async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, built.code, built.timeout || 7000);
            const resObj = r && r.result;
            if (resObj && resObj.success) {
              claimedCount++;
              overviewMarketCache.set(p.id, {
                updatedAt: Date.now(),
                active: Array.isArray(resObj.active) ? resObj.active : [],
                closed: Array.isArray(resObj.closed) ? resObj.closed : [],
                deliveries: Array.isArray(resObj.deliveries) ? resObj.deliveries : [],
                activeLimit: Number(resObj.activeLimit) || (resObj.premium ? 20 : 5),
                premium: Boolean(resObj.premium),
                zeny: Number(resObj.zeny) || 0
              });
            }
          } catch (_) {}
        });
        const clients = await runWithConcurrency(profiles, 6, p =>
          querySingleProfileOverview(p, evalProfilePort, false)
        );
        sendJSON({
          success: true,
          claimedProfilesCount: claimedCount,
          clients
        });
        return true;
      }

      if (op === 'toggle_autosell') {
        const profile = profiles.find(p => p && p.id === pid);
        if (!profile) {
          sendJSON({ success: false, error: 'ไม่พบโปรไฟล์ที่ระบุ' }, 404);
          return true;
        }
        let stored = loadProfileAutoSellStore(profile.id);
        if (profile.debugPort && (!Array.isArray(stored.rules) || stored.rules.length === 0)) {
          try {
            const curR = await evalProfilePort(profile.debugPort, buildAutoSellReadCode(), 3500);
            if (curR && curR.result && curR.result.config && Array.isArray(curR.result.config.rules) && curR.result.config.rules.length > 0) {
              stored = curR.result.config;
            }
          } catch (_) {}
        }
        stored.enabled = Boolean(payload.enabled);
        const cleanCfg = saveProfileAutoSellStore(profile.id, stored, { allowEmptyOverwrite: false, preserveEnabled: false });
        if (profile.debugPort) {
          await evalProfilePort(profile.debugPort, buildAutoSellSaveCode(cleanCfg, { allowEmptyOverwrite: false }), 4000).catch(() => {});
        }
        const updatedClient = await querySingleProfileOverview(profile, evalProfilePort, false);
        sendJSON({ success: true, enabled: cleanCfg.enabled, client: updatedClient });
        return true;
      }

      if (op === 'restore_autosell_from_peer') {
        let bestSource = null;
        let bestProfile = null;
        for (const p of profiles) {
          if (!p || !p.id || p.id === pid) continue;
          const st = loadProfileAutoSellStore(p.id);
          if (st && Array.isArray(st.rules) && st.rules.length > (bestSource ? bestSource.rules.length : 0)) {
            bestSource = st;
            bestProfile = p;
          }
        }
        if (!bestSource || !Array.isArray(bestSource.rules) || bestSource.rules.length === 0) {
          sendJSON({ success: false, error: 'ไม่พบรายการ List Auto-Sell จากจออื่นที่จะใช้กู้คืนได้' }, 400);
          return true;
        }
        const targets = (pid && pid !== 'all')
          ? profiles.filter(p => p && p.id === pid)
          : profiles.filter(p => {
              if (!p || !p.id) return false;
              const st = loadProfileAutoSellStore(p.id);
              return !Array.isArray(st.rules) || st.rules.length === 0;
            });
        if (targets.length === 0) {
          sendJSON({ success: false, error: 'ไม่มีจอที่ต้องกู้คืน List Auto-Sell' }, 400);
          return true;
        }
        let restoredCount = 0;
        await runWithConcurrency(targets, 6, async (tp) => {
          const nextRules = bestSource.rules.map((r, idx) => ({
            id: `rule_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
            itemName: String(r.itemName || '').trim(),
            minQty: Math.max(1, Number(r.minQty) || 1),
            sellMode: r.sellMode === 'min' ? 'min' : 'all',
            maxUnitPrice: Math.max(0, Math.min(1000000000, parseInt(r.maxUnitPrice, 10) || 0)),
            enabled: r.enabled !== false
          }));
          const cleanCfg = saveProfileAutoSellStore(tp.id, {
            enabled: true,
            priceStrategy: bestSource.priceStrategy || 'median',
            durationHours: bestSource.durationHours || loadGlobalMarketSettings().durationHours || 24,
            checkIntervalSec: bestSource.checkIntervalSec || 25,
            maxActiveListings: bestSource.maxActiveListings || 10,
            rules: nextRules
          }, { allowEmptyOverwrite: false });
          restoredCount++;
          if (tp.debugPort) {
            await evalProfilePort(tp.debugPort, buildAutoSellSaveCode(cleanCfg, { allowEmptyOverwrite: false }), 4000).catch(() => {});
          }
        });
        const clients = await runWithConcurrency(profiles, 6, p =>
          querySingleProfileOverview(p, evalProfilePort, false)
        );
        sendJSON({
          success: true,
          restoredCount,
          rulesCount: bestSource.rules.length,
          sourceName: (bestProfile && (bestProfile.lastCharName || bestProfile.name)) || 'จอหลัก',
          clients
        });
        return true;
      }

      if (op === 'trigger_autosell') {
        const targets = (pid && pid !== 'all')
          ? profiles.filter(p => p && p.id === pid && p.debugPort)
          : profiles.filter(p => p && p.debugPort);
        if (targets.length === 0) {
          sendJSON({ success: false, error: 'ไม่มีจอเป้าหมายที่ออนไลน์อยู่' }, 400);
          return true;
        }
        const code = `(async () => {
          if (typeof window.runAutoMarketSellCycle === 'function') {
            await window.runAutoMarketSellCycle(true);
          }
          return { success: true };
        })()`;
        let triggered = 0;
        await runWithConcurrency(targets, 5, async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, code, 18000);
            if (r && r.result && r.result.success) triggered++;
          } catch (_) {}
        });
        const clients = await runWithConcurrency(profiles, 6, p =>
          querySingleProfileOverview(p, evalProfilePort, true)
        );
        sendJSON({
          success: true,
          triggeredCount: triggered,
          clients
        });
        return true;
      }

      sendJSON({ success: false, error: 'ไม่รู้จักคำสั่งตลาดส่วนกลาง: ' + op }, 400);
      return true;
    }
    return false;
  }

  // Global Halloween Exchange endpoint for the main-screen left drawer (/api/halloween)
  if (pathname === '/api/halloween') {
    const profiles = loadProfiles() || [];
    let store = loadGlobalHalloweenStore();

    if (req.method === 'GET') {
      const hasGlobalRules = Boolean(store.autoOpenKrathongBox) || Object.keys(store.rules || {}).some(k => store.rules[k] && (store.rules[k].enabled || store.rules[k].autoUse));
      const clients = await Promise.all(profiles.map(async (p, pIdx) => {
        const readCode = buildHalloweenReadCode(pIdx, profiles.length);
        const base = {
          id: p.id,
          name: p.name || p.id,
          charName: p.charName || p.characterName || '',
          online: false,
          candy: 0,
          pumpkin: 0,
          zeny: 0,
          exchanging: false,
          lastLog: '',
          quotaState: {},
          ownedByItem: {},
          readyCount: 0
        };
        if (!p.debugPort) return base;
        try {
          let r = await evalProfilePort(p.debugPort, readCode, 2800);
          let st = r && r.result && r.result.success ? r.result : null;
          if (!st) return base;
          const clientRules = (st.config && st.config.rules) || {};
          const clientHasRules = Boolean(st.autoOpenKrathongBox) || Object.keys(clientRules).some(k => clientRules[k] && (clientRules[k].enabled || clientRules[k].autoUse));
          if (!hasGlobalRules && clientHasRules && Object.keys(store.rules || {}).length === 0) {
            store = saveGlobalHalloweenStore({
              enabled: st.enabled !== false,
              autoOpenKrathongBox: Boolean(st.autoOpenKrathongBox),
              rules: clientRules
            });
          } else if ((store.enabled || store.autoOpenKrathongBox || hasGlobalRules) && !clientHasRules && !st.eventEnded) {
            const syncRes = await evalProfilePort(p.debugPort, buildHalloweenSaveCode(store), 2800);
            if (syncRes && syncRes.result && syncRes.result.success) st = syncRes.result;
          }
          const readyCount = Array.isArray(st.items) ? st.items.filter(it => it && it.ready).length : 0;
          return {
            id: p.id,
            name: p.name || p.id,
            charName: p.charName || p.characterName || '',
            online: true,
            candy: Number(st.candy) || 0,
            pumpkin: Number(st.pumpkin) || 0,
            zeny: Number(st.zeny) || 0,
            autoOpenKrathongBox: Boolean(st.autoOpenKrathongBox),
            exchanging: Boolean(st.exchanging),
            lastLog: st.lastLog || '',
            quotaState: (st.live && st.live.quotaState) || {},
            ownedByItem: (st.live && st.live.ownedByItem) || {},
            readyCount,
            config: st.config || store
          };
        } catch (_) {
          return base;
        }
      }));
      sendJSON({
        success: true,
        config: store,
        catalog: WITCH_HAZEL_ITEMS,
        clients
      });
      return true;
    }

    if (req.method === 'POST') {
      const payload = await readBody(req);
      if (!payload) {
        sendJSON({ success: false, error: 'Invalid JSON' }, 400);
        return true;
      }
      const op = payload.op || 'save';
      const targetId = payload.profileId && payload.profileId !== 'all' ? String(payload.profileId) : null;

      if (op === 'save' || op === 'apply_all') {
        store = saveGlobalHalloweenStore(payload);
        const code = buildHalloweenSaveCode(store);
        const targets = (op === 'apply_all' || !targetId)
          ? profiles.filter(p => p && p.debugPort)
          : profiles.filter(p => p && p.debugPort && p.id === targetId);
        let applied = 0;
        await Promise.all(targets.map(async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, code, 3500);
            if (r && r.result && r.result.success) applied++;
          } catch (_) {}
        }));
        sendJSON({
          success: true,
          config: store,
          appliedCount: applied,
          appliedOnline: applied
        });
        return true;
      }

      if (op === 'exchange_now') {
        if ((payload.rules && typeof payload.rules === 'object') || payload.autoOpenKrathongBox !== undefined) {
          store = saveGlobalHalloweenStore(payload);
        }
        const targets = targetId
          ? profiles.filter(p => p && p.debugPort && p.id === targetId)
          : profiles.filter(p => p && p.debugPort);
        if (targets.length === 0) {
          sendJSON({ success: false, error: 'ไม่มีจอเกมที่ออนไลน์อยู่' }, 400);
          return true;
        }
        const code = buildHalloweenExchangeNowCode({
          itemId: payload.itemId || null,
          autoOpenKrathongBox: store.autoOpenKrathongBox,
          rules: store.rules
        });
        const results = await Promise.all(targets.map(async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, code, 25000);
            return Object.assign({ profileId: p.id, name: p.name || p.id }, (r && r.result) || { success: false, error: r?.error || 'ไม่ตอบสนอง' });
          } catch (e) {
            return { profileId: p.id, name: p.name || p.id, success: false, error: e.message };
          }
        }));
        const okList = results.filter(x => x && x.success);
        if (okList.length === 0) {
          const firstErr = (results[0] && results[0].error) || 'วัตถุดิบยังไม่พอแลก หรือจอเกมไม่ตอบสนอง';
          sendJSON({ success: false, error: firstErr, results });
          return true;
        }
        sendJSON({
          success: true,
          triggeredCount: okList.length,
          summary: okList.map(x => `${x.name}: ${x.summary || x.message || 'กำลังเดินไปแลก'}`).join(' · '),
          results
        });
        return true;
      }

      if (op === 'use_now') {
        if ((payload.rules && typeof payload.rules === 'object') || payload.autoOpenKrathongBox !== undefined) {
          store = saveGlobalHalloweenStore(payload);
        }
        const targets = targetId
          ? profiles.filter(p => p && p.debugPort && p.id === targetId)
          : profiles.filter(p => p && p.debugPort);
        if (targets.length === 0) {
          sendJSON({ success: false, error: 'ไม่มีจอเกมที่ออนไลน์อยู่' }, 400);
          return true;
        }
        const code = buildHalloweenUseNowCode({
          autoOpenKrathongBox: store.autoOpenKrathongBox,
          rules: store.rules
        });
        const results = await Promise.all(targets.map(async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, code, 30000);
            return Object.assign({ profileId: p.id, name: p.name || p.id }, (r && r.result) || { success: false, error: r?.error || 'ไม่ตอบสนอง' });
          } catch (e) {
            return { profileId: p.id, name: p.name || p.id, success: false, error: e.message };
          }
        }));
        const okList = results.filter(x => x && x.success);
        const activeList = okList.filter(x => x.used || x.navigating);
        if (okList.length === 0) {
          const firstErr = (results[0] && results[0].error) || 'ไม่สามารถเปิดใช้ไอเทมได้ หรือจอเกมไม่ตอบสนอง';
          sendJSON({ success: false, error: firstErr, results });
          return true;
        }
        const summaryText = activeList.length > 0
          ? activeList.slice(0, 6).map(x => `${x.name}: ${x.summary}`).join(' · ') + (activeList.length > 6 ? ` (+อีก ${activeList.length - 6} จอ)` : '')
          : `ตรวจสอบครบ ${okList.length} จอ — ไม่มีไอเทมที่ต้องเปิดใช้ในกระเป๋าตอนนี้`;
        sendJSON({
          success: true,
          triggeredCount: okList.length,
          usedCount: activeList.length,
          summary: summaryText,
          results
        });
        return true;
      }

      if (op === 'autosell') {
        const itemName = String(payload.itemName || '').trim();
        const minQty = Math.max(1, Math.min(9999, parseInt(payload.minQty, 10) || 1));
        if (!itemName) {
          sendJSON({ success: false, error: 'ไม่ระบุชื่อไอเทม' }, 400);
          return true;
        }
        const targets = targetId
          ? profiles.filter(p => p && p.debugPort && p.id === targetId)
          : profiles.filter(p => p && p.debugPort);
        const code = `(() => {
          let storedCfg = null;
          try {
            const pid = window.__pmProfileId;
            const raw = (pid && localStorage.getItem('pelican_' + pid + '__auto_market_sell_cfg')) || localStorage.getItem('pelican_auto_market_sell_cfg');
            if (raw) storedCfg = JSON.parse(raw);
          } catch (_) {}
          const c = window.__autoMarketSellConfig || (window.__autoMarketSellConfig = Object.assign({ rules: [] }, storedCfg || {}));
          if (!Array.isArray(c.rules) || (c.rules.length === 0 && storedCfg && Array.isArray(storedCfg.rules) && storedCfg.rules.length > 0)) {
            c.rules = (storedCfg && Array.isArray(storedCfg.rules)) ? storedCfg.rules.slice() : [];
          }
          const name = ${JSON.stringify(itemName)};
          const existing = c.rules.find(r => r && String(r.itemName || '').trim().toLowerCase() === name.toLowerCase());
          if (existing) {
            existing.minQty = ${minQty};
            existing.enabled = true;
          } else {
            const defMode = /\\bcard\\b|การ์ด/i.test(name) ? 'min' : 'all';
            c.rules.push({ id: 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6), itemName: name, minQty: ${minQty}, sellMode: defMode, maxUnitPrice: 0, enabled: true });
          }
          c.enabled = true;
          delete c.__userClearedAt;
          try { localStorage.setItem('pelican_auto_market_sell_cfg', JSON.stringify(c)); } catch (e) { return { success: false, error: e.message }; }
          try { const box = document.getElementById('p-autosell-hud-rules-container'); if (box && typeof window.renderAutoSellHudRulesHtml === 'function') box.innerHTML = window.renderAutoSellHudRulesHtml(); } catch (e) {}
          return { success: true, count: c.rules.length, enabled: !!c.enabled };
        })()`;
        let applied = 0;
        await Promise.all(targets.map(async (p) => {
          try {
            const r = await evalProfilePort(p.debugPort, code, 3500);
            if (r && r.result && r.result.success) applied++;
          } catch (_) {}
        }));
        sendJSON({ success: true, appliedOnline: applied, itemName, minQty });
        return true;
      }

      sendJSON({ success: false, error: 'ไม่รู้จักคำสั่ง halloween: ' + op }, 400);
      return true;
    }
    return false;
  }

  const m = pathname.match(/^\/api\/profiles\/([^/]+)\/(inventory|inventory-action|market|halloween|autosell)$/);
  if (!m) return false;
  const [, id, kind] = m;
  const profiles = loadProfiles();
  const profile = profiles.find(p => p.id === id);
  if (!profile) {
    sendJSON({ success: false, error: 'ไม่พบโปรไฟล์นี้' }, 404);
    return true;
  }

  if (kind === 'autosell') {
    const buildOtherProfilesMeta = () => profiles
      .filter(p => p && p.id && p.id !== id)
      .map(p => {
        const stored = loadProfileAutoSellStore(p.id);
        return {
          id: p.id,
          name: p.name || p.id,
          charName: p.lastCharName || '',
          account: p.account || '',
          online: Boolean(p.debugPort),
          rulesCount: (stored.rules || []).length,
          enabled: Boolean(stored.enabled)
        };
      });

    if (req.method === 'GET') {
      if (profile.debugPort) {
        try {
          const stored = loadProfileAutoSellStore(id);
          const r = await evalProfilePort(profile.debugPort, buildAutoSellReadCode(), 4500);
          if (r && r.result && r.result.success && r.result.config) {
            const liveRules = Array.isArray(r.result.config.rules) ? r.result.config.rules : [];
            const storedRules = Array.isArray(stored.rules) ? stored.rules : [];
            if (liveRules.length === 0 && storedRules.length > 0 && !r.result.userClearedAt) {
              const restored = await evalProfilePort(profile.debugPort, buildAutoSellSaveCode(stored, { allowEmptyOverwrite: false }), 4500).catch(() => null);
              const finalRes = (restored && restored.result && restored.result.success)
                ? restored.result
                : Object.assign({}, r.result, { config: stored });
              sendJSON(Object.assign({}, finalRes, {
                offline: false,
                otherProfiles: buildOtherProfilesMeta()
              }));
              return true;
            }
            if (liveRules.length > 0 || r.result.userClearedAt) {
              saveProfileAutoSellStore(id, r.result.config, { allowEmptyOverwrite: Boolean(r.result.userClearedAt) });
            }
            sendJSON(Object.assign({}, r.result, {
              offline: false,
              otherProfiles: buildOtherProfilesMeta()
            }));
            return true;
          }
        } catch (_) {}
      }
      const fallbackCfg = loadProfileAutoSellStore(id);
      sendJSON({
        success: true,
        offline: true,
        config: fallbackCfg,
        ruleStates: {},
        activeCount: 0,
        maxListings: Number(fallbackCfg.maxActiveListings) || 8,
        isBotRunning: false,
        bagItemsSummary: [],
        otherProfiles: buildOtherProfilesMeta()
      });
      return true;
    }

    if (req.method === 'POST') {
      const payload = await readBody(req);
      if (!payload) {
        sendJSON({ success: false, error: 'Invalid JSON' }, 400);
        return true;
      }
      const op = payload.op || 'save';

      if (op === 'save') {
        const cleanCfg = saveProfileAutoSellStore(id, payload.config || payload, { allowEmptyOverwrite: true, preserveEnabled: false });
        if (profile.debugPort) {
          try {
            const r = await evalProfilePort(profile.debugPort, buildAutoSellSaveCode(cleanCfg, { allowEmptyOverwrite: true }), 4500);
            if (r && r.result && r.result.success) {
              sendJSON(Object.assign({}, r.result, {
                offline: false,
                otherProfiles: buildOtherProfilesMeta()
              }));
              return true;
            }
          } catch (_) {}
        }
        sendJSON({
          success: true,
          offline: true,
          config: cleanCfg,
          ruleStates: {},
          activeCount: 0,
          maxListings: Number(cleanCfg.maxActiveListings) || 8,
          isBotRunning: false,
          bagItemsSummary: [],
          otherProfiles: buildOtherProfilesMeta()
        });
        return true;
      }

      if (op === 'sell_rule_now') {
        if (!profile.debugPort) {
          sendJSON({ success: false, error: 'จอนี้ออฟไลน์อยู่ ไม่สามารถสั่งขายทันทีได้' }, 400);
          return true;
        }
        if (payload.config) {
          const cleanCfg = saveProfileAutoSellStore(id, payload.config, { allowEmptyOverwrite: false });
          await evalProfilePort(profile.debugPort, buildAutoSellSaveCode(cleanCfg, { allowEmptyOverwrite: false }), 4000).catch(() => {});
        }
        const ruleId = String(payload.ruleId || '').trim();
        const sellCode = `(async () => {
          if (typeof window.sellSingleRuleNow !== 'function') return { success: false, error: 'ไม่พบฟังก์ชัน sellSingleRuleNow ในเกม' };
          await window.sellSingleRuleNow(${JSON.stringify(ruleId)});
          return (${buildAutoSellReadCode()});
        })()`;
        const r = await evalProfilePort(profile.debugPort, sellCode, 15000);
        sendJSON(r && r.result ? Object.assign({}, r.result, { otherProfiles: buildOtherProfilesMeta() }) : { success: false, error: r?.error || 'สั่งขายทันทีไม่สำเร็จ' });
        return true;
      }

      if (op === 'check_now') {
        if (!profile.debugPort) {
          sendJSON({ success: false, error: 'จอนี้ออฟไลน์อยู่ ไม่สามารถตรวจสอบกระเป๋าทันทีได้' }, 400);
          return true;
        }
        if (payload.config) {
          const cleanCfg = saveProfileAutoSellStore(id, payload.config, { allowEmptyOverwrite: false });
          await evalProfilePort(profile.debugPort, buildAutoSellSaveCode(cleanCfg, { allowEmptyOverwrite: false }), 4000).catch(() => {});
        }
        const checkCode = `(async () => {
          ${buildMarketGlobalRuntimeSnippet(loadGlobalMarketSettings())};
          if (typeof window.runAutoMarketSellCycle === 'function') {
            await window.runAutoMarketSellCycle(true);
          }
          return (${buildAutoSellReadCode()});
        })()`;
        const r = await evalProfilePort(profile.debugPort, checkCode, 20000);
        sendJSON(r && r.result ? Object.assign({}, r.result, { otherProfiles: buildOtherProfilesMeta() }) : { success: false, error: r?.error || 'ตรวจสอบกระเป๋าไม่สำเร็จ' });
        return true;
      }

      if (op === 'copy_to') {
        const sourceCfg = payload.config
          ? saveProfileAutoSellStore(id, payload.config, { allowEmptyOverwrite: false })
          : loadProfileAutoSellStore(id);
        if (profile.debugPort && payload.config) {
          await evalProfilePort(profile.debugPort, buildAutoSellSaveCode(sourceCfg, { allowEmptyOverwrite: false }), 3500).catch(() => {});
        }
        const mode = payload.mode === 'merge' ? 'merge' : 'replace';
        const copyEnabled = payload.copyEnabled !== false;
        const rawTargetIds = payload.targetIds === 'all'
          ? profiles.filter(p => p && p.id && p.id !== id).map(p => p.id)
          : (Array.isArray(payload.targetIds) ? payload.targetIds.map(String) : []);
        const targetIdSet = new Set(rawTargetIds.filter(tid => tid && tid !== id));
        const targets = profiles.filter(p => p && targetIdSet.has(p.id));
        if (targets.length === 0) {
          sendJSON({ success: false, error: 'กรุณาเลือกจอปลายทางอย่างน้อย 1 จอ' }, 400);
          return true;
        }

        let appliedOnline = 0;
        let savedOffline = 0;
        await Promise.all(targets.map(async (tp) => {
          const existing = loadProfileAutoSellStore(tp.id);
          let nextRules;
          if (mode === 'merge') {
            const byName = new Map();
            (existing.rules || []).forEach(r => {
              if (!r || !r.itemName) return;
              byName.set(r.itemName.trim().toLowerCase(), Object.assign({}, r));
            });
            (sourceCfg.rules || []).forEach((r, idx) => {
              if (!r || !r.itemName) return;
              const k = r.itemName.trim().toLowerCase();
              if (byName.has(k)) {
                const prev = byName.get(k);
                prev.minQty = r.minQty;
                prev.sellMode = r.sellMode;
                prev.maxUnitPrice = Math.max(0, Math.min(1000000000, parseInt(r.maxUnitPrice, 10) || 0));
                prev.enabled = r.enabled !== false;
              } else {
                byName.set(k, {
                  id: `rule_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
                  itemName: r.itemName.trim(),
                  minQty: r.minQty,
                  sellMode: r.sellMode,
                  maxUnitPrice: Math.max(0, Math.min(1000000000, parseInt(r.maxUnitPrice, 10) || 0)),
                  enabled: r.enabled !== false
                });
              }
            });
            nextRules = Array.from(byName.values());
          } else {
            nextRules = (sourceCfg.rules || []).map((r, idx) => ({
              id: `rule_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              itemName: String(r.itemName || '').trim(),
              minQty: Math.max(1, Number(r.minQty) || 1),
              sellMode: r.sellMode === 'min' ? 'min' : 'all',
              maxUnitPrice: Math.max(0, Math.min(1000000000, parseInt(r.maxUnitPrice, 10) || 0)),
              enabled: r.enabled !== false
            }));
          }

          const targetCfg = saveProfileAutoSellStore(tp.id, {
            enabled: copyEnabled ? Boolean(sourceCfg.enabled) : Boolean(existing.enabled),
            priceStrategy: sourceCfg.priceStrategy || 'median',
            checkIntervalSec: sourceCfg.checkIntervalSec || 25,
            maxActiveListings: sourceCfg.maxActiveListings || 10,
            rules: nextRules
          });

          if (tp.debugPort) {
            try {
              const r = await evalProfilePort(tp.debugPort, buildAutoSellSaveCode(targetCfg), 4000);
              if (r && r.result && r.result.success) {
                appliedOnline++;
                return;
              }
            } catch (_) {}
          }
          savedOffline++;
        }));

        sendJSON({
          success: true,
          totalTargets: targets.length,
          appliedOnline,
          savedOffline,
          rulesCount: (sourceCfg.rules || []).length,
          otherProfiles: buildOtherProfilesMeta()
        });
        return true;
      }

      sendJSON({ success: false, error: 'ไม่รู้จักคำสั่ง autosell: ' + op }, 400);
      return true;
    }
    return false;
  }

  if (!profile.debugPort) {
    sendJSON({ success: false, error: 'จอนี้ออฟไลน์อยู่' }, 400);
    return true;
  }

  if (kind === 'inventory' && req.method === 'GET') {
    const r = await evalProfilePort(profile.debugPort, buildInventoryCode(), 5000);
    sendJSON(r && r.result ? r.result : { success: false, error: r?.error || 'อ่านกระเป๋าไม่สำเร็จ' });
    return true;
  }

  if (kind === 'halloween' && req.method === 'GET') {
    const r = await evalProfilePort(profile.debugPort, buildHalloweenReadCode(), 5000);
    sendJSON(r && r.result ? r.result : { success: false, error: r?.error || 'อ่านข้อมูลแลกของ Halloween ไม่สำเร็จ' });
    return true;
  }

  if (req.method !== 'POST' || kind === 'inventory') return false;
  const payload = await readBody(req);
  if (!payload) {
    sendJSON({ success: false, error: 'Invalid JSON' }, 400);
    return true;
  }

  if (kind === 'halloween') {
    const op = payload.op || 'save';
    if (op === 'save') {
      saveGlobalHalloweenStore(payload);
      const r = await evalProfilePort(profile.debugPort, buildHalloweenSaveCode(payload), 5000);
      sendJSON(r && r.result ? r.result : { success: false, error: r?.error || 'บันทึกตั้งค่า Halloween ไม่สำเร็จ' });
      return true;
    }
    if (op === 'exchange_now') {
      if ((payload.rules && typeof payload.rules === 'object') || payload.autoOpenKrathongBox !== undefined) saveGlobalHalloweenStore(payload);
      const r = await evalProfilePort(profile.debugPort, buildHalloweenExchangeNowCode(payload), 25000);
      sendJSON(r && r.result ? r.result : { success: false, error: r?.error || 'สั่งแลกของลอยกระทงไม่สำเร็จ' });
      return true;
    }
    if (op === 'use_now') {
      if ((payload.rules && typeof payload.rules === 'object') || payload.autoOpenKrathongBox !== undefined) saveGlobalHalloweenStore(payload);
      const r = await evalProfilePort(profile.debugPort, buildHalloweenUseNowCode(payload), 30000);
      sendJSON(r && r.result ? r.result : { success: false, error: r?.error || 'สั่งเปิดใช้ของลอยกระทงไม่สำเร็จ' });
      return true;
    }
    if (op === 'apply_all') {
      saveGlobalHalloweenStore(payload);
      const code = buildHalloweenSaveCode(payload);
      let applied = 0;
      for (const p of profiles) {
        if (!p.debugPort) continue;
        try {
          const r = await evalProfilePort(p.debugPort, code, 4000);
          if (r && r.result && r.result.success) applied++;
        } catch (_) {}
      }
      const cur = await evalProfilePort(profile.debugPort, buildHalloweenReadCode(), 4000);
      sendJSON(Object.assign(cur && cur.result ? cur.result : { success: true }, { appliedCount: applied, appliedOnline: applied }));
      return true;
    }
    sendJSON({ success: false, error: 'ไม่รู้จักคำสั่ง halloween: ' + op }, 400);
    return true;
  }

  const built = kind === 'market' ? buildMarketCode(payload) : buildInventoryActionCode(payload);
  if (built.error) {
    sendJSON({ success: false, error: built.error }, 400);
    return true;
  }
  const r = await evalProfilePort(profile.debugPort, built.code, built.timeout || 5000);
  if (kind === 'market' && r && r.result && r.result.success) {
    if (Array.isArray(r.result.active)) {
      overviewMarketCache.set(profile.id, {
        updatedAt: Date.now(),
        active: r.result.active,
        closed: Array.isArray(r.result.closed) ? r.result.closed : [],
        deliveries: Array.isArray(r.result.deliveries) ? r.result.deliveries : [],
        activeLimit: Number(r.result.activeLimit) || (r.result.premium ? 20 : 5),
        premium: Boolean(r.result.premium),
        zeny: Number(r.result.zeny) || 0
      });
    } else if (payload && payload.op === 'list') {
      overviewMarketCache.delete(profile.id);
    }
  }
  sendJSON(r && r.result ? r.result : { success: false, error: r?.error || 'สั่งงานในเกมไม่สำเร็จ' });
  return true;
}

module.exports = {
  handleInventoryMarketRoute,
  WITCH_HAZEL_ITEMS,
  KRATHONG_LOOP_VER,
  HALLOWEEN_RUNTIME_INSTALL_JS,
  buildHalloweenReadCode,
  ensureKrathongRuntimeBackgroundSync,
  loadGlobalMarketSettings,
  buildMarketGlobalRuntimeSnippet,
  sanitizeAutoSellConfig,
  buildAutoSellReadCode
};
