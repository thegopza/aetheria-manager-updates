'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');

const {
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
} = require('../aether_ticket_api');

function makeTempConfigFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-ticket-test-'));
  return { dir, file: path.join(dir, 'aether_ticket_config.json') };
}

function makeReq(method, bodyObj) {
  const buf = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
  const req = new Readable({
    read() {
      if (buf.length) this.push(buf);
      this.push(null);
    }
  });
  req.method = method;
  return req;
}

async function callRoute(service, method, pathname, bodyObj) {
  const req = makeReq(method, bodyObj);
  let status = 200;
  let json = null;
  const handled = await service.handleRoute(req, {}, pathname, (payload, code = 200) => {
    status = code;
    json = payload;
  });
  return { handled, status, json };
}

test('constants and defaults match shared contract', () => {
  assert.equal(AETHER_TICKET_ITEM_ID, 97021);
  assert.equal(AETHER_TICKET_UNIT_ZENY, 100000000);
  assert.deepEqual(DEFAULT_SETTINGS, { triggerMillion: 150, keepMillion: 10, autoTrip: true });
  assert.ok(BUSY_FLAGS.includes('__isTicketBuying'));
});

test('sanitizeSettings clamps trigger/keep and accepts legacy Zeny keys', () => {
  assert.deepEqual(sanitizeSettings({}), { triggerMillion: 150, keepMillion: 10, autoTrip: true });
  assert.deepEqual(sanitizeSettings({ triggerMillion: 50, keepMillion: -5, autoTrip: false }), {
    triggerMillion: 100,
    keepMillion: 0,
    autoTrip: false
  });
  assert.deepEqual(sanitizeSettings({ triggerMillion: 9999, keepMillion: 5000 }), {
    triggerMillion: 2000,
    keepMillion: 1900,
    autoTrip: true
  });
  assert.deepEqual(sanitizeSettings({ triggerZeny: 300000000, keepZeny: 25000000 }), {
    triggerMillion: 300,
    keepMillion: 25,
    autoTrip: true
  });
  assert.deepEqual(sanitizeSettings({ triggerMillion: 'abc', keepMillion: NaN }), {
    triggerMillion: 150,
    keepMillion: 10,
    autoTrip: true
  });
  // Integer rounding parity with bot.source.js (prevents infinite 30s configsEqual re-sync loops)
  assert.deepEqual(sanitizeSettings({ triggerMillion: 150.7, keepMillion: 10.4 }), {
    triggerMillion: 151,
    keepMillion: 10,
    autoTrip: true
  });
  const decEntry = sanitizeProfileEntry({ enabled: true, triggerMillion: 200.6, keepMillion: 15.2 });
  assert.equal(decEntry.triggerMillion, 201);
  assert.equal(decEntry.keepMillion, 15);
  let syncedDec = null;
  vm.runInNewContext(buildSyncClientCode({ enabled: true, triggerMillion: 300.4, keepMillion: 20.6, autoTrip: true }), {
    window: { setAetherTicketConfig(c) { syncedDec = c; return c; } }
  });
  assert.deepEqual({ ...syncedDec }, { enabled: true, triggerMillion: 300, keepMillion: 21, autoTrip: true });
});

test('sanitizeProfileEntry and resolveEffectiveConfig support overrides and null reset', () => {
  const entry = sanitizeProfileEntry({ enabled: true, triggerMillion: 300, keepMillion: 20, autoTrip: false });
  assert.deepEqual(resolveEffectiveConfig(entry, DEFAULT_SETTINGS), {
    enabled: true,
    triggerMillion: 300,
    keepMillion: 20,
    autoTrip: false
  });

  const cleared = sanitizeProfileEntry({ triggerMillion: null, keepMillion: '', autoTrip: null }, entry);
  assert.equal(cleared.enabled, true);
  assert.equal(cleared.triggerMillion, null);
  assert.equal(cleared.keepMillion, null);
  assert.equal(cleared.autoTrip, null);
  assert.deepEqual(resolveEffectiveConfig(cleared, { triggerMillion: 250, keepMillion: 30, autoTrip: true }), {
    enabled: true,
    triggerMillion: 250,
    keepMillion: 30,
    autoTrip: true
  });
});

test('computeAetherTicketBuyPlan matches exact math across 100M/105M/150M/220M/500M/1950M', () => {
  // trigger 100M with default keep 10M -> effectiveKeep clamped to 0 so 100M buys 1 ticket
  assert.deepEqual(computeAetherTicketBuyPlan(100000000, { triggerMillion: 100, keepMillion: 10 }), {
    shouldBuy: true, qty: 1, triggerZeny: 100000000, effectiveKeepZeny: 0
  });
  assert.deepEqual(computeAetherTicketBuyPlan(105000000, { triggerMillion: 100, keepMillion: 10 }), {
    shouldBuy: true, qty: 1, triggerZeny: 100000000, effectiveKeepZeny: 0
  });
  assert.deepEqual(computeAetherTicketBuyPlan(99999999, { triggerMillion: 100, keepMillion: 10 }), {
    shouldBuy: false, qty: 0, triggerZeny: 100000000, effectiveKeepZeny: 0
  });

  // trigger 150M, keep 10M
  assert.deepEqual(computeAetherTicketBuyPlan(150000000, { triggerMillion: 150, keepMillion: 10 }), {
    shouldBuy: true, qty: 1, triggerZeny: 150000000, effectiveKeepZeny: 10000000
  });
  assert.deepEqual(computeAetherTicketBuyPlan(149999999, { triggerMillion: 150, keepMillion: 10 }), {
    shouldBuy: false, qty: 0, triggerZeny: 150000000, effectiveKeepZeny: 10000000
  });

  // 220M with trigger 150M, keep 10M -> floor((220-10)/100) = 2
  assert.deepEqual(computeAetherTicketBuyPlan(220000000, { triggerMillion: 150, keepMillion: 10 }), {
    shouldBuy: true, qty: 2, triggerZeny: 150000000, effectiveKeepZeny: 10000000
  });

  // 500M with trigger 200M, keep 50M -> floor((500-50)/100) = 4
  assert.deepEqual(computeAetherTicketBuyPlan(500000000, { triggerMillion: 200, keepMillion: 50 }), {
    shouldBuy: true, qty: 4, triggerZeny: 200000000, effectiveKeepZeny: 50000000
  });

  // 1950M with trigger 500M, keep 100M -> floor((1950-100)/100) = 18
  assert.deepEqual(computeAetherTicketBuyPlan(1950000000, { triggerMillion: 500, keepMillion: 100 }), {
    shouldBuy: true, qty: 18, triggerZeny: 500000000, effectiveKeepZeny: 100000000
  });
});

test('isJailMap detects prison/jail maps and excludes dungeon', () => {
  assert.equal(isJailMap('คุก'), true);
  assert.equal(isJailMap('เรือนจำกลาง'), true);
  assert.equal(isJailMap('Prison'), true);
  assert.equal(isJailMap('คุกใต้ดิน'), false);
  assert.equal(isJailMap('เมืองหลวงโซลเฮเวน'), false);
});

test('buildSyncClientCode uses setAetherTicketConfig when available and namespaced localStorage otherwise', () => {
  // Path 1: bot exposes window.setAetherTicketConfig
  let savedArg = null;
  const ctx1 = {
    window: {
      setAetherTicketConfig(cfg) {
        savedArg = cfg;
        return cfg;
      }
    }
  };
  const r1 = vm.runInNewContext(buildSyncClientCode({ enabled: true, triggerMillion: 300, keepMillion: 20, autoTrip: false }), ctx1);
  assert.equal(r1.ok, true);
  assert.equal(r1.via, 'setAetherTicketConfig');
  assert.deepEqual({ ...savedArg }, { enabled: true, triggerMillion: 300, keepMillion: 20, autoTrip: false });

  // Path 2: fallback localStorage with __pmProfileId namespace
  const lsData = {};
  const ctx2 = {
    window: { __pmProfileId: 'p1' },
    localStorage: {
      setItem(k, v) { lsData[k] = v; }
    }
  };
  const r2 = vm.runInNewContext(buildSyncClientCode({ enabled: true, triggerMillion: 150, keepMillion: 10, autoTrip: true }), ctx2);
  assert.equal(r2.ok, true);
  assert.equal(r2.via, 'localStorage');
  assert.deepEqual(JSON.parse(lsData.pelican_p1__aether_ticket_cfg), {
    enabled: true, triggerMillion: 150, keepMillion: 10, autoTrip: true
  });

  // Path 3: fallback localStorage without __pmProfileId
  const lsPlain = {};
  const ctx3 = {
    window: {},
    localStorage: {
      setItem(k, v) { lsPlain[k] = v; }
    }
  };
  vm.runInNewContext(buildSyncClientCode({ enabled: false, triggerMillion: 200, keepMillion: 0, autoTrip: false }), ctx3);
  assert.deepEqual(JSON.parse(lsPlain.pelican_aether_ticket_cfg), {
    enabled: false, triggerMillion: 200, keepMillion: 0, autoTrip: false
  });
});

test('buildBuyNowCode handles outdated bot and async triggerAetherTicketBuyNow', async () => {
  const outdated = await vm.runInNewContext(buildBuyNowCode(), { window: {} });
  assert.equal(outdated.success, false);
  assert.equal(outdated.reason, 'bot_outdated');

  const okRes = await vm.runInNewContext(buildBuyNowCode(), {
    window: {
      async triggerAetherTicketBuyNow() {
        return { success: true, started: true, requestedQty: 2 };
      }
    }
  });
  assert.equal(okRes.success, true);
  assert.equal(okRes.requestedQty, 2);
});

test('REST routes GET/settings/toggle/buy-now enforce validation, sync, and persistence', async () => {
  const { dir, file } = makeTempConfigFile();
  try {
    const profiles = [
      { id: 'p1', name: 'Farmer 1', username: 'acc1', debugPort: 49801 },
      { id: 'p2', name: 'Farmer 2', username: 'acc2', debugPort: 49802 },
      { id: 'p3', name: 'Offline 3', username: 'acc3', debugPort: null },
      { id: 'p4', name: 'Jailed 4', username: 'acc4', debugPort: 49804 }
    ];
    const lives = {
      p1: { online: true, map: 'ทุ่งหญ้า', zeny: 250000000, ticketCount: 2, isTicketBuying: false, aetherTicketConfig: null, charName: 'Hero1' },
      p2: { online: true, map: 'ทุ่งหญ้า', zeny: 50000000, ticketCount: 1, isTicketBuying: false, aetherTicketConfig: null, charName: 'Hero2' },
      p4: { online: true, map: 'คุก', zeny: 500000000, ticketCount: 0, isTicketBuying: false, aetherTicketConfig: null, charName: 'Jailbird' }
    };
    const evalCalls = [];
    const svc = createAetherTicketService({
      loadProfiles: () => profiles,
      queryProfileState: async (p) => lives[p.id] || null,
      evalProfilePort: async (port, code) => {
        evalCalls.push({ port, code });
        if (code.includes('triggerAetherTicketBuyNow')) {
          return { success: true, result: { success: true, started: true } };
        }
        return { success: true, result: { ok: true, via: 'setAetherTicketConfig', config: {} } };
      },
      configFile: file
    });

    // Initial GET
    const g0 = await callRoute(svc, 'GET', '/api/aether-ticket');
    assert.equal(g0.handled, true);
    assert.equal(g0.status, 200);
    assert.equal(g0.json.summary.totalClients, 4);
    assert.equal(g0.json.summary.onlineClients, 3);
    assert.equal(g0.json.summary.enabledClients, 0);
    assert.equal(g0.json.summary.totalTickets, 3);
    assert.equal(g0.json.summary.totalTicketValueZeny, 300000000);
    assert.equal(g0.json.summary.readyClients, 0);

    // Update global settings
    const s1 = await callRoute(svc, 'POST', '/api/aether-ticket/settings', {
      triggerMillion: 200, keepMillion: 20, autoTrip: false
    });
    assert.equal(s1.status, 200);
    assert.deepEqual(s1.json.settings, { triggerMillion: 200, keepMillion: 20, autoTrip: false });
    assert.equal(s1.json.syncedCount, 2); // p1 & p2 (p3 offline, p4 jailed)

    // Toggle single profile with override
    const t1 = await callRoute(svc, 'POST', '/api/aether-ticket/toggle', {
      profileId: 'p1', enabled: true, triggerMillion: 150, keepMillion: 10, autoTrip: true
    });
    assert.equal(t1.status, 200);
    const p1Row = t1.json.clients.find(c => c.profileId === 'p1');
    assert.equal(p1Row.enabled, true);
    assert.equal(p1Row.effectiveTriggerMillion, 150);
    assert.equal(p1Row.effectiveKeepMillion, 10);
    assert.equal(p1Row.plannedQty, 2);
    assert.equal(p1Row.readyToBuy, true);
    assert.equal(t1.json.summary.readyClients, 1);

    // Clear override with null / ''
    const tClear = await callRoute(svc, 'POST', '/api/aether-ticket/toggle', {
      profileId: 'p1', triggerMillion: null, keepMillion: '', autoTrip: null
    });
    const p1After = tClear.json.clients.find(c => c.profileId === 'p1');
    assert.equal(p1After.triggerMillion, null);
    assert.equal(p1After.keepMillion, null);
    assert.equal(p1After.autoTrip, null);
    assert.equal(p1After.effectiveTriggerMillion, 200);
    assert.equal(p1After.effectiveKeepMillion, 20);
    assert.equal(p1After.effectiveAutoTrip, false);

    // Bulk toggle '*' with onlyOnline
    const tStar = await callRoute(svc, 'POST', '/api/aether-ticket/toggle', {
      profileId: '*', enabled: true, onlyOnline: true
    });
    assert.equal(tStar.json.clients.find(c => c.profileId === 'p1').enabled, true);
    assert.equal(tStar.json.clients.find(c => c.profileId === 'p2').enabled, true);
    assert.equal(tStar.json.clients.find(c => c.profileId === 'p3').enabled, false);

    // Bulk toggle with profileIds array
    const tArr = await callRoute(svc, 'POST', '/api/aether-ticket/toggle', {
      profileIds: ['p2', 'p4'], enabled: false
    });
    assert.equal(tArr.json.clients.find(c => c.profileId === 'p2').enabled, false);
    assert.equal(tArr.json.clients.find(c => c.profileId === 'p4').enabled, false);

    // Missing profileId on toggle
    const tBad = await callRoute(svc, 'POST', '/api/aether-ticket/toggle', { enabled: true });
    assert.equal(tBad.status, 400);

    // buy-now validation cases
    const bMiss = await callRoute(svc, 'POST', '/api/aether-ticket/buy-now', { profileId: 'nope' });
    assert.equal(bMiss.status, 404);
    const bOff = await callRoute(svc, 'POST', '/api/aether-ticket/buy-now', { profileId: 'p3' });
    assert.equal(bOff.status, 400);
    const bJail = await callRoute(svc, 'POST', '/api/aether-ticket/buy-now', { profileId: 'p4' });
    assert.equal(bJail.status, 400);
    const bLow = await callRoute(svc, 'POST', '/api/aether-ticket/buy-now', { profileId: 'p2' });
    assert.equal(bLow.status, 400);

    // buy-now success on p1
    const bOk = await callRoute(svc, 'POST', '/api/aether-ticket/buy-now', { profileId: 'p1' });
    assert.equal(bOk.status, 200);
    assert.equal(bOk.json.success, true);
    assert.ok(evalCalls.some(c => c.port === 49801 && c.code.includes('triggerAetherTicketBuyNow')));

    // Verify persistence on disk
    assert.ok(fs.existsSync(file));
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(persisted.settings.triggerMillion, 200);
    assert.equal(persisted.profiles.p1.enabled, true);

    // Unknown route returns false
    const u = await callRoute(svc, 'GET', '/api/other');
    assert.equal(u.handled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('busy flag __isTicketBuying is wired across all 5 manager modules', () => {
  const managerDir = path.resolve(__dirname, '..');
  for (const rel of [
    'bot_auto_update.js',
    'card_book_api.js',
    'stone_book_api.js',
    'card_market_api.js',
    'premium_api.js'
  ]) {
    const content = fs.readFileSync(path.join(managerDir, rel), 'utf8');
    assert.ok(content.includes('__isTicketBuying'), `${rel} must include __isTicketBuying`);
  }
});
