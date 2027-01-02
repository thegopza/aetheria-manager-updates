'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MANAGER_DIR = path.resolve(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(MANAGER_DIR, 'server.js'), 'utf8');
const appJsSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'app.js'), 'utf8');
const indexHtmlSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'index.html'), 'utf8');
const updateLogSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'update_log.js'), 'utf8');

function extractActionBranch(actionType) {
  const marker = `} else if (payload.type === '${actionType}') {`;
  const start = serverSrc.indexOf(marker);
  assert.ok(start >= 0, `Expected handler for ${actionType}`);
  const next = serverSrc.indexOf('} else if (payload.type === ', start + marker.length);
  const body = serverSrc.slice(start + marker.length, next > start ? next : serverSrc.length);
  return (payload) => vm.runInNewContext(`(() => { ${body.replace(/return\s+`/, 'return `').replace(/\}\s*$/, '')} })()`, {
    payload,
    JSON,
    Number,
    String,
    Boolean,
    Math,
    Object,
    Array
  });
}

function makeSandbox(overrides = {}) {
  const store = new Map();
  const dom = {};
  const ctx = Object.assign({
    console,
    JSON,
    Number,
    String,
    Boolean,
    Math,
    Object,
    Array,
    localStorage: {
      _map: store,
      getItem(k) { return store.has(k) ? store.get(k) : null; },
      setItem(k, v) { store.set(k, String(v)); },
      removeItem(k) { store.delete(k); }
    },
    document: {
      getElementById(id) { return dom[id] || null; },
      querySelector() { return null; }
    },
    _dom: dom
  }, overrides);
  ctx.window = ctx;
  return ctx;
}

function buildActionCode(actionType, payload) {
  const marker = `} else if (payload.type === '${actionType}') {`;
  const start = serverSrc.indexOf(marker);
  assert.ok(start >= 0, `Missing handler for ${actionType}`);
  const next = serverSrc.indexOf('\n  } else if (payload.type === ', start + marker.length);
  const branch = serverSrc.slice(start + marker.length, next);
  return vm.runInNewContext(`(() => {\n${branch}\n})()`, {
    payload,
    JSON,
    Number,
    String,
    Boolean,
    Math,
    Object,
    Array
  });
}

test('server.js update-buff-potions uses canonical pelican_buff_potion_config and passes real sync status', () => {
  const code = buildActionCode('update-buff-potions', {
    type: 'update-buff-potions',
    config: { 90308: { enabled: true, targetQty: 25 } }
  });
  const ctx = makeSandbox({
    syncBuffPotionsToGame: () => ({ success: true, sent: true, synced: true })
  });
  ctx.localStorage.setItem('pelican_buff_potions_cfg', JSON.stringify({ 90306: { enabled: true, targetQty: 10 } }));
  const res = vm.runInNewContext(code, ctx);
  assert.equal(res.success, true);
  assert.equal(res.synced, true);
  const saved = JSON.parse(ctx.localStorage.getItem('pelican_buff_potion_config'));
  assert.equal(saved['90306'].enabled, true, 'must fall back read legacy plural key');
  assert.equal(saved['90308'].enabled, true);
  assert.equal(saved['90308'].targetQty, 25);

  // When syncBuffPotionsToGame returns false, must report synced: false
  const ctxFail = makeSandbox({
    syncBuffPotionsToGame: () => false
  });
  const resFail = vm.runInNewContext(code, ctxFail);
  assert.equal(resFail.synced, false);

  // sync-buff-potions must reflect real failure when helper returns false or is missing
  const syncCode = buildActionCode('sync-buff-potions', { type: 'sync-buff-potions' });
  const rMissing = vm.runInNewContext(syncCode, makeSandbox());
  assert.equal(rMissing.success, false);
  assert.equal(rMissing.synced, false);

  const rFalse = vm.runInNewContext(syncCode, makeSandbox({ syncBuffPotionsToGame: () => false }));
  assert.equal(rFalse.success, false);
  assert.equal(rFalse.synced, false);

  const rOk = vm.runInNewContext(syncCode, makeSandbox({ syncBuffPotionsToGame: () => ({ success: true, sent: true }) }));
  assert.equal(rOk.success, true);
  assert.equal(rOk.synced, true);
});

test('server.js update-ingame-auto-config handles stayAlert boolean and sends auto_set', () => {
  const sent = [];
  const code = buildActionCode('update-ingame-auto-config', {
    type: 'update-ingame-auto-config',
    config: { stayAlert: true }
  });
  const ctx = makeSandbox({
    getColyseusRoom: () => ({ send: (op, data) => sent.push({ op, data }) }),
    getLiveCharacterData: () => ({ auto: { config: { basicAttack: true, stayAlert: false } } })
  });
  const res = vm.runInNewContext(code, ctx);
  assert.equal(res.success, true);
  assert.equal(res.sent, true);
  assert.equal(res.config.stayAlert, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op, 'auto_set');
  assert.equal(sent[0].data.config.stayAlert, true);
  const stored = JSON.parse(ctx.localStorage.getItem('pelican_ingame_auto_cfg'));
  assert.equal(stored.stayAlert, true);
});

test('server.js update-stand-spot and capture-stand-spot persist config and handle helper fallback', () => {
  // Fallback path (no bot helper)
  const updCode = buildActionCode('update-stand-spot', {
    type: 'update-stand-spot',
    config: { enabled: true, map: 'ถนนต้นหลิว ⭐⭐', tileX: 45.4, tileY: 35.6, toleranceTiles: 99, returnIfDrifted: false }
  });
  const dom = {
    'p-stand-spot-enabled': { checked: false },
    'p-stand-spot-x': { value: '' },
    'p-stand-spot-y': { value: '' },
    'p-stand-spot-tol': { value: '' },
    'p-stand-spot-return': { checked: true },
    'p-stand-spot-summary': { innerText: '' }
  };
  const ctx = makeSandbox({
    document: { getElementById: (id) => dom[id] || null, querySelector: () => null }
  });
  const r1 = vm.runInNewContext(updCode, ctx);
  assert.equal(r1.success, true);
  assert.deepEqual(JSON.parse(JSON.stringify(r1.config)), {
    enabled: true,
    map: 'ถนนต้นหลิว',
    tileX: 45,
    tileY: 36,
    toleranceTiles: 20,
    returnIfDrifted: false
  });
  assert.equal(dom['p-stand-spot-enabled'].checked, true);
  assert.equal(dom['p-stand-spot-x'].value, '45');
  assert.equal(dom['p-stand-spot-y'].value, '36');
  assert.equal(dom['p-stand-spot-tol'].value, '20');
  assert.equal(dom['p-stand-spot-return'].checked, false);
  assert.equal(dom['p-stand-spot-summary'].innerText, 'ถนนต้นหลิว (45, 36)');
  const saved = JSON.parse(ctx.localStorage.getItem('pelican_stand_spot_cfg'));
  assert.equal(saved.tileX, 45);
  assert.equal(saved.tileY, 36);

  // Bot helper delegation path
  let helperPatch = null;
  const ctxHelper = makeSandbox({
    setStandSpotConfig(p) {
      helperPatch = p;
      this.__standSpotConfig = Object.assign({ enabled: false, map: '', tileX: null, tileY: null, toleranceTiles: 2, returnIfDrifted: true }, p);
      return this.__standSpotConfig;
    }
  });
  const r2 = vm.runInNewContext(updCode, ctxHelper);
  assert.equal(r2.success, true);
  assert.equal(helperPatch.tileX, 45);
  assert.equal(helperPatch.toleranceTiles, 20);

  // capture-stand-spot fallback
  const capCode = buildActionCode('capture-stand-spot', { type: 'capture-stand-spot' });
  const ctxNoPos = makeSandbox();
  const rNoPos = vm.runInNewContext(capCode, ctxNoPos);
  assert.equal(rNoPos.success, false);

  const ctxCap = makeSandbox({
    __currentPos: { x: 1456, y: 1136, tileX: 45, tileY: 35 },
    getCurrentMapName: () => 'หุบสุสานมังกรรูน 🌙🌙',
    document: { getElementById: (id) => dom[id] || null, querySelector: () => null }
  });
  const rCap = vm.runInNewContext(capCode, ctxCap);
  assert.equal(rCap.success, true);
  assert.equal(rCap.config.enabled, true);
  assert.equal(rCap.config.map, 'หุบสุสานมังกรรูน');
  assert.equal(rCap.config.tileX, 45);
  assert.equal(rCap.config.tileY, 35);
  assert.equal(dom['p-stand-spot-summary'].innerText, 'หุบสุสานมังกรรูน (45, 35)');

  // capture-stand-spot bot helper delegation
  const ctxCapHelper = makeSandbox({
    captureCurrentStandSpot: () => ({ success: true, config: { enabled: true, map: 'ผาลอยรูนฟ้า', tileX: 12, tileY: 34, toleranceTiles: 2, returnIfDrifted: true } })
  });
  const rCapH = vm.runInNewContext(capCode, ctxCapHelper);
  assert.equal(rCapH.success, true);
  assert.equal(rCapH.config.map, 'ผาลอยรูนฟ้า');
});

test('server.js default botConfig & live telemetry include stayAlert, standSpotConfig, and currentPos', () => {
  assert.match(serverSrc, /standSpotConfig:\s*\{\s*enabled:\s*false,\s*map:\s*"",\s*tileX:\s*null,\s*tileY:\s*null,\s*toleranceTiles:\s*2,\s*returnIfDrifted:\s*true\s*\}/);
  assert.match(serverSrc, /stayAlert:\s*savedInGameAuto\.stayAlert !== undefined \? !!savedInGameAuto\.stayAlert : \(liveAutoCfg\.stayAlert === true\)/);
  assert.match(serverSrc, /standSpotConfig:\s*standSpotConfig,/);
  assert.match(serverSrc, /currentPos:\s*currentPos,/);
  assert.doesNotMatch(
    serverSrc.slice(serverSrc.indexOf("payload.type === 'update-buff-potions'"), serverSrc.indexOf("payload.type === 'sync-buff-potions'")),
    /localStorage\.setItem\('pelican_buff_potions_cfg'/
  );
});

test('app.js renders and wires #p-ingame-stay-alert and #p-stand-spot-* controls with focus guards', () => {
  assert.match(appJsSrc, /id="p-ingame-stay-alert"/);
  assert.match(appJsSrc, /bindIgAutoField\('#p-ingame-stay-alert', 'stayAlert'\)/);
  assert.match(appJsSrc, /setIgCb\('#p-ingame-stay-alert', ig\.stayAlert\)/);

  for (const id of [
    'p-stand-spot-enabled',
    'p-stand-spot-x',
    'p-stand-spot-y',
    'p-stand-spot-tol',
    'p-stand-spot-return',
    'p-btn-capture-stand-spot',
    'p-stand-spot-summary'
  ]) {
    assert.match(appJsSrc, new RegExp(`id="${id}"`), `Missing DOM id ${id}`);
  }
  assert.match(appJsSrc, /type:\s*'update-stand-spot'/);
  assert.match(appJsSrc, /type:\s*'capture-stand-spot'/);
  assert.match(appJsSrc, /isCentral \? 'disabled title=/);
  assert.match(appJsSrc, /if \(spX && !isCtrlBusy\(spX\)\)/);
  assert.match(appJsSrc, /if \(spY && !isCtrlBusy\(spY\)\)/);
  assert.match(appJsSrc, /if \(spTol && !isCtrlBusy\(spTol\)/);

  // Ensure no duplicate stand-spot sync block
  const syncBlocks = appJsSrc.match(/const spEn = hud\.querySelector\('#p-stand-spot-enabled'\);/g) || [];
  assert.equal(syncBlocks.length, 1, 'Stand-spot poll sync block must appear exactly once');
});

test('index.html bumps v4.63.29 and update_log.js v4.63.29 follows user-friendly Rule 2.1', () => {
  const appVerMatch = indexHtmlSrc.match(/app\.js\?v=(\d+\.\d+\.\d+(?:\.\d+)?)/);
  assert.ok(appVerMatch, 'index.html must include cache-busted app.js');
  const latestVerMatch = updateLogSrc.match(/version:\s*'v(\d+\.\d+\.\d+(?:\.\d+)?)'/);
  assert.ok(latestVerMatch, 'UPDATE_LOGS[0] must define a version');
  const htmlLogVerMatch = indexHtmlSrc.match(/update_log\.js\?v=(\d+\.\d+\.\d+(?:\.\d+)?)/);
  assert.ok(htmlLogVerMatch, 'index.html must include cache-busted update_log.js');
  assert.equal(htmlLogVerMatch[1], latestVerMatch[1], 'index.html update_log.js ?v= must match latest UPDATE_LOGS entry');
  const cmpVer = (a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  assert.ok(cmpVer(appVerMatch[1], '4.63.29') >= 0, 'app.js ?v= must be >= 4.63.29');
  assert.ok(cmpVer(htmlLogVerMatch[1], '4.63.29') >= 0, 'update_log.js ?v= must be >= 4.63.29');
  assert.match(updateLogSrc, /version:\s*'v4\.63\.29'/);

  const entryMatch = updateLogSrc.match(/version:\s*'v4\.63\.29'[\s\S]*?\n\s*\},/);
  assert.ok(entryMatch, 'v4.63.29 entry must exist in update_log.js');
  assert.doesNotMatch(
    entryMatch[0],
    /bot\.js|app\.js|server\.js|room\.send|localStorage|pelican_|auto_set|move_to|inv_use|buffItems|syncBuffPotions|standSpotConfig/i,
    'update_log.js must not leak internal code/file/function/packet names'
  );
});

test('app.js captureSpotBtn and syncPotionBtn unwrap nested sendWebHudAction envelopes accurately', async () => {
  const start = appJsSrc.indexOf('const unwrapWebHudActionResult = (r) => {');
  const end = appJsSrc.indexOf('// Security & Humanize listeners', start);
  assert.ok(start > 0 && end > start, 'Expected unwrapWebHudActionResult + captureSpotBtn block');
  const capBlock = appJsSrc.slice(start, end);

  const syncStart = appJsSrc.indexOf("const syncPotionBtn = hudEl.querySelector('.p-btn-sync-potion-game');");
  const syncEnd = appJsSrc.indexOf("const buyPotionBtn = hudEl.querySelector('.p-btn-buy-potion-now');", syncStart);
  assert.ok(syncStart > 0 && syncEnd > syncStart, 'Expected syncPotionBtn block');
  const syncBlock = appJsSrc.slice(syncStart, syncEnd);

  const toasts = [];
  const spotEnCb = { checked: false };
  const spotXInp = { value: '' };
  const spotYInp = { value: '' };
  const spotTolInp = { value: '' };
  const spotRetCb = { checked: false };
  const sumEl = { innerText: '' };
  const captureSpotBtn = { onclick: null };
  const syncPotionBtn = { onclick: null };
  let nextResp = null;

  const ctx = {
    profileId: 'prof_1',
    spotEnCb,
    spotXInp,
    spotYInp,
    spotTolInp,
    spotRetCb,
    formatStandSpotText: (cfg) => `${cfg.map} (${cfg.tileX}, ${cfg.tileY})`,
    sendWebHudAction: async () => nextResp,
    showToast: (msg, kind) => toasts.push({ msg, kind }),
    hudEl: {
      querySelector(sel) {
        if (sel === '#p-btn-capture-stand-spot') return captureSpotBtn;
        if (sel === '#p-stand-spot-summary') return sumEl;
        if (sel === '.p-btn-sync-potion-game') return syncPotionBtn;
        return null;
      }
    }
  };
  vm.runInNewContext(`${capBlock}\n${syncBlock}`, ctx);

  // 1) Nested server.js:12273 success envelope for capture-stand-spot
  nextResp = {
    success: true,
    result: {
      success: true,
      result: {
        success: true,
        config: { enabled: true, map: 'ผาลอยรูนฟ้า', tileX: 45, tileY: 36, toleranceTiles: 4, returnIfDrifted: true }
      }
    }
  };
  await captureSpotBtn.onclick();
  assert.equal(spotEnCb.checked, true);
  assert.equal(spotXInp.value, '45');
  assert.equal(spotYInp.value, '36');
  assert.equal(spotTolInp.value, '4');
  assert.equal(spotRetCb.checked, true);
  assert.equal(sumEl.innerText, 'ผาลอยรูนฟ้า (45, 36)');
  assert.equal(toasts[toasts.length - 1].kind, 'success');

  // 2) Nested failure envelope shows inner reason
  nextResp = { success: true, result: { success: true, result: { success: false, reason: 'ยังไม่พบพิกัดตัวละคร' } } };
  await captureSpotBtn.onclick();
  assert.equal(toasts[toasts.length - 1].kind, 'error');
  assert.match(toasts[toasts.length - 1].msg, /ยังไม่พบพิกัดตัวละคร/);

  // 3) sync-buff-potions honest warning when synced: false
  nextResp = { success: true, result: { success: true, result: { success: false, synced: false, error: 'room closed' } } };
  await syncPotionBtn.onclick();
  assert.equal(toasts[toasts.length - 1].kind, 'warning');
  assert.match(toasts[toasts.length - 1].msg, /room closed/);

  // 4) sync-buff-potions success when synced: true
  nextResp = { success: true, result: { success: true, result: { success: true, synced: true } } };
  await syncPotionBtn.onclick();
  assert.equal(toasts[toasts.length - 1].kind, 'success');
});

test('server.js update-ingame-auto-config fails closed without real auto.config and prefers live store getter', () => {
  const code = buildActionCode('update-ingame-auto-config', {
    type: 'update-ingame-auto-config',
    config: { stayAlert: true }
  });

  // 1) Missing charData -> fail closed, no auto_set sent
  const sent1 = [];
  const r1 = vm.runInNewContext(code, makeSandbox({
    getColyseusRoom: () => ({ send: (op, data) => sent1.push({ op, data }) })
  }));
  assert.equal(r1.success, false);
  assert.equal(r1.sent, false);
  assert.equal(r1.reason, 'auto_config_not_ready');
  assert.equal(sent1.length, 0);

  // 2) Empty auto.config {} -> fail closed, no auto_set sent
  const sent2 = [];
  const r2 = vm.runInNewContext(code, makeSandbox({
    getColyseusRoom: () => ({ send: (op, data) => sent2.push({ op, data }) }),
    getLiveCharacterData: () => ({ auto: { config: {} } })
  }));
  assert.equal(r2.success, false);
  assert.equal(r2.sent, false);
  assert.equal(r2.reason, 'auto_config_not_ready');
  assert.equal(sent2.length, 0);

  // 3) Prefers __pmLiveStoreGetters.character() over stale getLiveCharacterData / __latestCharacterData
  const sent3 = [];
  const r3 = vm.runInNewContext(code, makeSandbox({
    getColyseusRoom: () => ({ send: (op, data) => sent3.push({ op, data }) }),
    __pmLiveStoreGetters: {
      character: () => ({ auto: { config: { hpPercent: 75, buffItems: [90301, 90302], basicAttack: true } } })
    },
    getLiveCharacterData: () => ({ auto: { config: { hpPercent: 40, buffItems: [90308], basicAttack: false } } }),
    __latestCharacterData: { auto: { config: { hpPercent: 10, buffItems: [], basicAttack: false } } }
  }));
  assert.equal(r3.success, true);
  assert.equal(r3.sent, true);
  assert.equal(sent3.length, 1);
  assert.equal(sent3[0].op, 'auto_set');
  assert.equal(sent3[0].data.config.hpPercent, 75);
  assert.deepEqual(Array.from(sent3[0].data.config.buffItems), [90301, 90302]);
  assert.equal(sent3[0].data.config.stayAlert, true);
});

test('tower_carry.js setGameAutoState never sends empty config when auto.config is missing', () => {
  const towerSrc = fs.readFileSync(path.join(MANAGER_DIR, 'tower_carry.js'), 'utf8');
  const start = towerSrc.indexOf('function setGameAutoState(room, enabled, configPatch) {');
  const end = towerSrc.indexOf('function getMissingDamageBuffs(', start);
  assert.ok(start >= 0 && end > start, 'Expected setGameAutoState in tower_carry.js');
  const fnSrc = towerSrc.slice(start, end);

  const runCase = (overrides) => {
    const sent = [];
    const ctx = makeSandbox(Object.assign({
      Date,
      towerRuntime: { lastAutoSetAt: 0 }
    }, overrides));
    vm.runInNewContext(fnSrc, ctx);
    const room = { send: (op, data) => sent.push({ op, data }) };
    return { setGameAutoState: ctx.setGameAutoState, room, sent, ctx };
  };

  // 1) Missing charData + enabled: false + configPatch -> sends { enabled: false } ONLY (no config)
  const c1 = runCase({});
  const ok1 = c1.setGameAutoState(c1.room, false, { autoRevive: false, flyWing: false });
  assert.equal(ok1, true);
  assert.equal(c1.sent.length, 1);
  assert.equal(c1.sent[0].op, 'auto_set');
  assert.deepEqual(JSON.parse(JSON.stringify(c1.sent[0].data)), { enabled: false });
  assert.equal('config' in c1.sent[0].data, false);

  // 2) Empty auto.config {} + enabled: true + configPatch -> sends { enabled: true } ONLY (no config)
  const c2 = runCase({ getLiveCharacterData: () => ({ auto: { config: {} } }) });
  const ok2 = c2.setGameAutoState(c2.room, true, { huntRadiusTiles: 'all' });
  assert.equal(ok2, true);
  assert.equal(c2.sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(c2.sent[0].data)), { enabled: true });

  // 3) Missing charData + no boolean enabled + configPatch -> sends nothing, returns false
  const c3 = runCase({});
  const ok3 = c3.setGameAutoState(c3.room, undefined, { huntRadiusTiles: 'all' });
  assert.equal(ok3, false);
  assert.equal(c3.sent.length, 0);

  // 4) Real auto.config via __pmLiveStoreGetters.character() -> preserves existing fields & patches
  const c4 = runCase({
    __pmLiveStoreGetters: {
      character: () => ({ auto: { config: { hpPercent: 80, buffItems: [90301, 90302], basicAttack: true } } })
    },
    getLiveCharacterData: () => ({ auto: { config: { hpPercent: 40, buffItems: [90308] } } })
  });
  const ok4 = c4.setGameAutoState(c4.room, true, { huntRadiusTiles: 'all' });
  assert.equal(ok4, true);
  assert.equal(c4.sent.length, 1);
  assert.equal(c4.sent[0].data.enabled, true);
  assert.equal(c4.sent[0].data.config.hpPercent, 80);
  assert.deepEqual(Array.from(c4.sent[0].data.config.buffItems), [90301, 90302]);
  assert.equal(c4.sent[0].data.config.huntRadiusTiles, 'all');
});

test('inventory_market_api.js syncLoyKrathongAutoBuffPotions caps at 12 and guards missing auto.config', () => {
  const invSrc = fs.readFileSync(path.join(MANAGER_DIR, 'inventory_market_api.js'), 'utf8');
  const start = invSrc.indexOf('window.syncLoyKrathongAutoBuffPotions = function () {');
  const end = invSrc.indexOf('window.floatKrathongsAtPond = async function', start);
  assert.ok(start >= 0 && end > start, 'Expected syncLoyKrathongAutoBuffPotions in inventory_market_api.js');
  const fnSrc = invSrc.slice(start, end);

  const runSync = (overrides) => {
    const sent = [];
    const ctx = makeSandbox(Object.assign({
      Set,
      EVENT_BUFF_POTIONS: [90992, 90993],
      getActiveOpenGameRoom: () => ({ send: (op, data) => sent.push({ op, data }) }),
      __halloweenExchangeConfig: { rules: { 90992: { autoUse: true } } }
    }, overrides));
    vm.runInNewContext(fnSrc, ctx);
    const res = ctx.syncLoyKrathongAutoBuffPotions();
    return { res, sent, ctx };
  };

  // 1) Missing auto.config -> returns false, sends nothing
  const s1 = runSync({});
  assert.equal(s1.res, false);
  assert.equal(s1.sent.length, 0);

  // 2) Empty auto.config {} -> returns false, sends nothing
  const s2 = runSync({ getLiveCharacterData: () => ({ auto: { config: {} } }) });
  assert.equal(s2.res, false);
  assert.equal(s2.sent.length, 0);

  // 3) Keeps up to 12 buffItems and preserves existing auto.config fields
  const existing11 = [90301, 90302, 90303, 90304, 90305, 90306, 90307, 90308, 90309, 90310, 90311];
  const s3 = runSync({
    __pmLiveStoreGetters: {
      character: () => ({ auto: { config: { hpPercent: 72, hpItems: [90001], buffItems: existing11 } } })
    },
    getLiveCharacterData: () => ({ auto: { config: { hpPercent: 40, buffItems: [90308] } } })
  });
  assert.equal(s3.res, true);
  assert.equal(s3.sent.length, 1);
  assert.equal(s3.sent[0].op, 'auto_set');
  assert.equal(s3.sent[0].data.config.hpPercent, 72);
  assert.deepEqual(Array.from(s3.sent[0].data.config.hpItems), [90001]);
  assert.equal(s3.sent[0].data.config.buffItems.length, 12);
  assert.deepEqual(Array.from(s3.sent[0].data.config.buffItems), [90992, ...existing11]);
});

test('update_log.js v4.63.34 matches index.html ?v= and obeys Rule 2.1 pure Thai', () => {
  const htmlLogVerMatch = indexHtmlSrc.match(/update_log\.js\?v=(\d+\.\d+\.\d+(?:\.\d+)?)/);
  assert.ok(htmlLogVerMatch, 'index.html must include cache-busted update_log.js');
  assert.equal(htmlLogVerMatch[1], '4.63.34', 'index.html update_log.js ?v= must be 4.63.34');

  const latestVerMatch = updateLogSrc.match(/version:\s*'v(\d+\.\d+\.\d+(?:\.\d+)?)'/);
  assert.ok(latestVerMatch, 'UPDATE_LOGS[0] must define a version');
  assert.equal(latestVerMatch[1], '4.63.34', 'UPDATE_LOGS[0] must be v4.63.34');

  const entryMatch = updateLogSrc.match(/version:\s*'v4\.63\.34'[\s\S]*?\n\s*\},/);
  assert.ok(entryMatch, 'v4.63.34 entry must exist in update_log.js');
  assert.doesNotMatch(
    entryMatch[0],
    /bot\.js|app\.js|server\.js|tower_carry|inventory_market|room\.send|localStorage|pelican_|auto_set|buffItems|slice\(|__pmLiveStoreGetters|__latestCharacterData|syncLoyKrathong|setGameAutoState|auto_config_not_ready|\.css|#[a-z0-9_-]+|\/api\//i,
    'v4.63.34 update_log.js entry must not leak internal code/file/function/variable/packet names'
  );
});
