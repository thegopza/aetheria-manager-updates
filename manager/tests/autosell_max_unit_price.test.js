'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  sanitizeAutoSellConfig: sanitizeInvAutoSell,
  buildAutoSellReadCode,
  buildMarketGlobalRuntimeSnippet
} = require('../inventory_market_api');
const {
  sanitizeAutoSellConfig: sanitizeCardAutoSell,
  ensureCardsInProfileAutoSellStore,
  buildEnsureCardAutoSellSnippet
} = require('../card_market_api');

function createMarketSandbox({ bagItems = [], activeListings = [], autoSellRules = [], smartPriceFn = null, relistQueue = [] } = {}) {
  const sentPackets = [];
  let bag = bagItems.map(x => ({ ...x }));
  const listeners = new Map();

  const room = {
    connection: { isOpen: true },
    onMessage(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
      return () => {
        const arr = listeners.get(type) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    send(type, data) {
      const copy = JSON.parse(JSON.stringify(data));
      sentPackets.push({ type, data: copy });
      if (type === 'market' && data && data.op === 'list') {
        const target = bag.find(b => Number(b.slot) === Number(data.slot));
        if (target) {
          target.qty -= Number(data.qty) || 0;
          if (target.qty <= 0) {
            bag = bag.filter(b => Number(b.slot) !== Number(data.slot));
          }
        }
      }
      if (type === 'market' && data && data.op === 'mine') {
        const cbs = (listeners.get('market_mine') || []).slice();
        setImmediate(() => {
          cbs.forEach(cb => cb({ active: activeListings, closed: [], deliveries: [] }));
        });
      }
    }
  };

  const storage = new Map();
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date,
    Math,
    JSON,
    Set,
    Map,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Promise,
    parseInt,
    setTimeout: (fn, ms) => { if (ms >= 1000) return 1; fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    document: { getElementById: () => null }
  };
  sandbox.window = sandbox;
  sandbox.__pmProfileId = 'prof_maxprice_test';
  sandbox.__gameRoom = room;
  sandbox.getGameRoom = () => room;
  sandbox.getBagItems = () => bag.map(x => ({ ...x }));
  sandbox.getLiveCharacterData = () => ({ level: 95, baseLevel: 95, zeny: 50000000, buffs: [{ skillId: 'ui:token' }] });
  sandbox.__getClientLiveState = () => ({ level: 95, zeny: 50000000, buffs: ['ui:token'] });
  sandbox.__autoMarketSellConfig = { enabled: true, priceStrategy: 'median', durationHours: 24, rules: autoSellRules };
  sandbox.__pmAutoRelistAfterCancel = relistQueue.map(x => ({ ...x }));
  sandbox.__lastMarketMine = { active: activeListings, closed: [], deliveries: [] };
  sandbox.__lastMarketMineCheckTs = Date.now();
  sandbox.__myMarketMineVerified = true;
  if (smartPriceFn) sandbox.fetchItemSmartSellPrice = smartPriceFn;

  return { sandbox, room, sentPackets, storage };
}

test('sanitizeAutoSellConfig in both inventory_market_api and card_market_api preserves and clamps maxUnitPrice', () => {
  for (const [label, fn] of [['inventory_market_api', sanitizeInvAutoSell], ['card_market_api', sanitizeCardAutoSell]]) {
    const out = fn({
      enabled: true,
      rules: [
        { id: 'r1', itemName: 'Accessory Enchant Rune', minQty: 3, sellMode: 'all', maxUnitPrice: 3000, enabled: true },
        { id: 'r2', itemName: 'Enchant Rune', minQty: 10, sellMode: 'all', maxUnitPrice: -500, enabled: true },
        { id: 'r3', itemName: 'Slime Card', minQty: 1, sellMode: 'min', maxUnitPrice: 999999999999, enabled: true },
        { id: 'r4', itemName: 'Elunium', minQty: 50, sellMode: 'all', enabled: true },
        { id: 'r5', itemName: 'Oridecon', minQty: 50, sellMode: 'all', maxUnitPrice: 'abc', enabled: true }
      ]
    });
    assert.equal(out.rules[0].maxUnitPrice, 3000, `${label}: valid maxUnitPrice`);
    assert.equal(out.rules[1].maxUnitPrice, 0, `${label}: negative clamped to 0`);
    assert.equal(out.rules[2].maxUnitPrice, 1000000000, `${label}: over 1B clamped to 1B`);
    assert.equal(out.rules[3].maxUnitPrice, 0, `${label}: missing defaults to 0`);
    assert.equal(out.rules[4].maxUnitPrice, 0, `${label}: invalid defaults to 0`);
  }
});

test('buildAutoSellReadCode returns maxUnitPrice on each rule', () => {
  const { sandbox } = createMarketSandbox({
    autoSellRules: [
      { id: 'r1', itemName: 'Accessory Enchant Rune', minQty: 3, sellMode: 'all', maxUnitPrice: 3500, enabled: true },
      { id: 'r2', itemName: 'Elunium', minQty: 10, sellMode: 'all', enabled: true }
    ]
  });
  const res = vm.runInNewContext(buildAutoSellReadCode(), sandbox);
  assert.equal(res.success, true);
  assert.equal(res.config.rules[0].maxUnitPrice, 3500);
  assert.equal(res.config.rules[1].maxUnitPrice, 0);
});

test('__pmProcessAutoRelistQueue clamps smart price to userRule.maxUnitPrice', async () => {
  const { sandbox, room, sentPackets } = createMarketSandbox({
    bagItems: [{ slot: 5, id: 90341, itemId: 90341, name: 'Accessory Enchant Rune', qty: 10, raw: { itemId: 90341, name: 'Accessory Enchant Rune', qty: 10 } }],
    autoSellRules: [{ id: 'r_aer', itemName: 'Accessory Enchant Rune', minQty: 3, sellMode: 'all', maxUnitPrice: 3000, enabled: true }],
    smartPriceFn: async () => ({ unitPrice: 499998, mode: 'undercut' }),
    relistQueue: [{ listingId: 101, itemId: 90341, itemName: 'Accessory Enchant Rune', normName: 'accessory enchant rune', refine: 0, qty: 10, prevUnitPrice: 499998, queuedAt: Date.now() }]
  });

  vm.runInNewContext(buildMarketGlobalRuntimeSnippet({ durationHours: 24 }), sandbox);
  const out = await sandbox.__pmProcessAutoRelistQueue(room);
  assert.equal(out.relistedCount, 1);
  const listPkt = sentPackets.find(p => p.type === 'market' && p.data && p.data.op === 'list');
  assert.ok(listPkt, 'expected market list packet');
  assert.equal(listPkt.data.qty, 10);
  assert.equal(listPkt.data.price, 30000);
});

test('__pmProcessAutoRelistQueue clamps prevUnitPrice fallback when smart price unavailable', async () => {
  const { sandbox, room, sentPackets } = createMarketSandbox({
    bagItems: [{ slot: 7, id: 90341, itemId: 90341, name: 'Accessory Enchant Rune', qty: 5, raw: { itemId: 90341, name: 'Accessory Enchant Rune', qty: 5 } }],
    autoSellRules: [{ id: 'r_aer', itemName: 'Accessory Enchant Rune', minQty: 1, sellMode: 'all', maxUnitPrice: 2800, enabled: true }],
    smartPriceFn: async () => null,
    relistQueue: [{ listingId: 102, itemId: 90341, itemName: 'Accessory Enchant Rune', normName: 'accessory enchant rune', refine: 0, qty: 5, prevUnitPrice: 500000, queuedAt: Date.now() }]
  });

  vm.runInNewContext(buildMarketGlobalRuntimeSnippet({ durationHours: 24 }), sandbox);
  const out = await sandbox.__pmProcessAutoRelistQueue(room);
  assert.equal(out.relistedCount, 1);
  const listPkt = sentPackets.find(p => p.type === 'market' && p.data && p.data.op === 'list');
  assert.ok(listPkt);
  assert.equal(listPkt.data.price, 14000);
});

test('room.send guard clamps auto-sell listings above maxUnitPrice while leaving manual and unlimited listings intact', () => {
  const { sandbox, room, sentPackets } = createMarketSandbox({
    bagItems: [
      { slot: 1, id: 90341, itemId: 90341, name: 'Accessory Enchant Rune', qty: 100 },
      { slot: 2, id: 90205, itemId: 90205, name: 'Elunium', qty: 10 }
    ],
    autoSellRules: [
      { id: 'r_aer', itemName: 'Accessory Enchant Rune', minQty: 3, sellMode: 'all', maxUnitPrice: 3000, enabled: true },
      { id: 'r_elu', itemName: 'Elunium', minQty: 1, sellMode: 'all', maxUnitPrice: 0, enabled: true }
    ]
  });

  vm.runInNewContext(buildMarketGlobalRuntimeSnippet({ durationHours: 24 }), sandbox);

  // Auto-sell over ceiling gets clamped
  sandbox.__isAutoSellingNow = true;
  room.send('market', { op: 'list', slot: 1, qty: 10, price: 4999980, hours: 24 });
  assert.equal(sentPackets[0].data.price, 30000);

  // Unlimited rule (maxUnitPrice: 0) is untouched
  room.send('market', { op: 'list', slot: 2, qty: 10, price: 500000, hours: 24 });
  assert.equal(sentPackets[1].data.price, 500000);

  // Manual listing outside auto-sell flags is untouched
  sandbox.__isAutoSellingNow = false;
  sandbox.__pmAllowManualSingleRuleList = false;
  room.send('market', { op: 'list', slot: 1, qty: 1, price: 500000, hours: 24 });
  assert.equal(sentPackets[2].data.price, 500000);
});

test('ensureCardsInProfileAutoSellStore preserves maxUnitPrice on merge and defaults new card rules to 0', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-maxprice-test-'));
  try {
    const storePath = path.join(tmpDir, 'autosell_configs.json');
    const bsDir = path.join(tmpDir, '_browser_storage');
    fs.mkdirSync(bsDir, { recursive: true });

    const oldTs = Date.now() - 10000;
    fs.writeFileSync(storePath, JSON.stringify({
      p1: {
        enabled: true,
        priceStrategy: 'median',
        updatedAt: oldTs,
        rules: [{ id: 'r1', itemName: 'Slime Card', minQty: 1, sellMode: 'min', maxUnitPrice: 0, enabled: true }]
      }
    }), 'utf8');

    const bsCfg = {
      enabled: true,
      priceStrategy: 'median',
      rules: [{ id: 'r1', itemName: 'Slime Card', minQty: 1, sellMode: 'min', maxUnitPrice: 250000, enabled: true }]
    };
    fs.writeFileSync(path.join(bsDir, 'p1.json'), JSON.stringify({ pelican_p1__auto_market_sell_cfg: JSON.stringify(bsCfg) }), 'utf8');

    const res = ensureCardsInProfileAutoSellStore('p1', ['Slime Card', 'Rabbit Card'], null, {
      autoSellStorePath: storePath,
      browserStorageDir: bsDir,
      explicitAssign: true
    });
    assert.equal(res.changed, true);
    assert.equal(res.config.rules.find(r => r.itemName === 'Slime Card').maxUnitPrice, 250000);
    assert.equal(res.config.rules.find(r => r.itemName === 'Rabbit Card').maxUnitPrice, 0);

    const snippet = buildEnsureCardAutoSellSnippet(['Wolf Card'], { explicitAssign: true });
    assert.match(snippet, /maxUnitPrice:\s*0/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inventory_market_api copy_to and restore_autosell_from_peer preserve maxUnitPrice', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'inventory_market_api.js'), 'utf8');
  const copyIdx = src.indexOf("if (op === 'copy_to')");
  assert.ok(copyIdx > 0);
  const copySlice = src.slice(copyIdx, copyIdx + 2400);
  const matches = copySlice.match(/maxUnitPrice/g) || [];
  assert.ok(matches.length >= 3, `expected maxUnitPrice in merge update, merge insert, and replace (found ${matches.length})`);

  const restoreIdx = src.indexOf("if (op === 'restore_autosell_from_peer')");
  assert.ok(restoreIdx > 0);
  const restoreSlice = src.slice(restoreIdx, restoreIdx + 1600);
  assert.match(restoreSlice, /maxUnitPrice/);
});

test('UI wiring, index.html cache-bust, and update_log.js Rule 2.1 compliance', () => {
  const invJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'inventory_market.js'), 'utf8');
  assert.match(invJs, /data-as="new-max-price"/);
  assert.match(invJs, /data-as-rule-max-price=/);
  assert.match(invJs, /newMaxPrice:\s*0/);

  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(appJs, /class="ws-max-price"/);
  assert.match(appJs, /maxUnitPrice:/);
  assert.match(appJs, /\.ws-name,\s*\.ws-min,\s*\.ws-max-price/);

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /inventory_market\.js\?v=4\.63\.29/);
  const appVerMatch = indexHtml.match(/app\.js\?v=(\d+\.\d+\.\d+(?:\.\d+)?)/);
  assert.ok(appVerMatch, 'index.html must include cache-busted app.js');
  const updateLog = fs.readFileSync(path.join(__dirname, '..', 'public', 'update_log.js'), 'utf8');
  const latestVerMatch = updateLog.match(/version:\s*'v(\d+\.\d+\.\d+(?:\.\d+)?)'/);
  assert.ok(latestVerMatch, 'UPDATE_LOGS[0] must define a version');
  const htmlLogVerMatch = indexHtml.match(/update_log\.js\?v=(\d+\.\d+\.\d+(?:\.\d+)?)/);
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

  const vStart = updateLog.indexOf("version: 'v4.63.29'");
  const vEnd = updateLog.indexOf("version: 'v4.63.28'");
  assert.ok(vStart > 0 && vEnd > vStart);
  const entry = updateLog.slice(vStart, vEnd);
  assert.match(entry, /ราคาเพดานสูงสุดต่อชิ้น/);
  for (const forbidden of ['maxUnitPrice', 'maxPrice', 'inventory_market', 'autosell_configs', 'fetchItemSmartSellPrice', 'sellSingleRuleNow', 'bot.js', 'app.js', 'room.send', 'op:']) {
    assert.equal(entry.includes(forbidden), false, `update_log v4.63.29 must not contain technical token: ${forbidden}`);
  }
});
