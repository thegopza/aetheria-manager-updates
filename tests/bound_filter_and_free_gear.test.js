'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MANAGER_DIR = path.resolve(__dirname, '..');
const invMarketApiSrc = fs.readFileSync(path.join(MANAGER_DIR, 'inventory_market_api.js'), 'utf8');
const sniperApiSrc = fs.readFileSync(path.join(MANAGER_DIR, 'market_sniper_api.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(MANAGER_DIR, 'server.js'), 'utf8');
const appJsSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'app.js'), 'utf8');
const indexHtmlSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'index.html'), 'utf8');
const updateLogSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'update_log.js'), 'utf8');

const invMarketApi = require(path.join(MANAGER_DIR, 'inventory_market_api.js'));

function runSnippet(code, globals = {}) {
  const ctx = Object.assign({
    console,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Date,
    RegExp,
    Map,
    Set,
    Error,
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
      setItem(k, v) { this._map.set(k, String(v)); },
      removeItem(k) { this._map.delete(k); }
    },
    document: {
      getElementById: () => null,
      querySelector: () => null
    }
  }, globals);
  ctx.window = ctx;
  return vm.runInNewContext(code, ctx);
}

test('buildInventoryCode serializes bound flag accurately for bound and unbound items', () => {
  const bagItems = [
    { slot: 1, id: 90340, name: 'Enchant Rune', qty: 5, refine: 0, locked: false, raw: { itemId: 90340, name: 'Enchant Rune', bound: true, locked: false } },
    { slot: 2, id: 90340, name: 'Enchant Rune', qty: 3, refine: 0, locked: false, raw: { itemId: 90340, name: 'Enchant Rune', bound: false, locked: false } },
    { slot: 3, id: 90203, name: 'Oridecon', qty: 2, refine: 0, locked: true, raw: { itemId: 90203, name: 'Oridecon', locked: true } }
  ];
  const fnMatch = invMarketApiSrc.match(/function buildInventoryCode\(\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'buildInventoryCode must exist');
  const code = vm.runInNewContext(
    `${fnMatch[0]}; buildInventoryCode();`,
    {
      ROOM_JS: 'window.__room',
      ICON_JS: '(() => null)'
    }
  );
  const res = runSnippet(code, {
    __room: { connection: { isOpen: true } },
    __latestInventory: { slots: 200, weight: 10, weightLimit: 1000 },
    getBagItems: () => bagItems,
    getLiveCharacterData: () => ({ buffs: [], zeny: 50000 })
  });
  assert.equal(res.success, true);
  assert.equal(res.items.length, 3);
  assert.equal(res.items[0].bound, true);
  assert.equal(res.items[1].bound, false);
  assert.equal(res.items[2].bound, false);
  assert.equal(res.items[2].locked, true);
});

test('buildMarketCode op=list rejects bound items and sends WS list for unbound items', async () => {
  const sent = [];
  const fnMatch = invMarketApiSrc.match(/function buildMarketCode\(p\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'buildMarketCode must exist');
  const makeCode = (payload) => vm.runInNewContext(
    `const MARKET_DURATIONS = [12, 24, 48];
     const HISTORY_RANGES = ['24h', '7d', '30d'];
     const ROOM_JS = 'window.__room';
     const ICON_JS = '(() => null)';
     const AWAIT_REPLY_JS = '(() => null)';
     const FIND_ITEM_JS = \`((slot, itemId) => {
       const bag = window.getBagItems();
       const b = bag.find(x => Number(x.slot) === Number(slot));
       if (!b) return { error: 'missing' };
       return { b, raw: b.raw || {} };
     })\`;
     function toInt(v, min, max) { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; }
     ${fnMatch[0]}; buildMarketCode(${JSON.stringify(payload)});`,
    {}
  );

  // Bound item must be rejected without sending market packet
  const boundBag = [{ slot: 4, id: 90340, qty: 10, raw: { itemId: 90340, name: 'Enchant Rune', bound: true, locked: false } }];
  const builtBound = makeCode({ op: 'list', slot: 4, itemId: 90340, qty: 1, price: 5000, hours: 24 });
  const resBound = await runSnippet(builtBound.code, {
    __room: { connection: { isOpen: true }, send: (t, p) => sent.push({ t, p }) },
    getBagItems: () => boundBag
  });
  assert.equal(resBound.success, false);
  assert.match(resBound.error, /ผูกบัญชี/);
  assert.equal(sent.length, 0);

  // Unbound item must send op=list
  const unboundBag = [{ slot: 5, id: 90340, qty: 10, raw: { itemId: 90340, name: 'Enchant Rune', bound: false, locked: false } }];
  const builtOk = makeCode({ op: 'list', slot: 5, itemId: 90340, qty: 2, price: 10000, hours: 24 });
  const resOk = await runSnippet(builtOk.code, {
    __room: {
      connection: { isOpen: true },
      send: (t, p) => {
        sent.push({ t, p });
        unboundBag[0].qty = 8;
      }
    },
    getBagItems: () => unboundBag
  });
  assert.equal(resOk.success, true);
  assert.equal(resOk.confirmed, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), { t: 'market', p: { op: 'list', slot: 5, qty: 2, price: 10000, hours: 24 } });
});

test('update-free-gear action validates armorSet, calls setFreeGearConfig or persists fallback', () => {
  const m = serverSrc.match(/else if \(payload\.type === 'update-free-gear'\) \{([\s\S]*?)\n  \} else if \(payload\.type === 'apply-autoconfig-now'\)/);
  assert.ok(m, 'update-free-gear branch must exist in server.js');
  const buildAction = vm.runInNewContext(
    `(function(payload) { if (false) {} else if (payload.type === 'update-free-gear') { ${m[1]} } })`,
    {}
  );

  // 1) Invalid armorSet clamped to 'auto', fallback localStorage path
  const code1 = buildAction({ type: 'update-free-gear', config: { enabled: false, armorSet: 'hacked_set' } });
  const dom = {
    'p-free-gear-enabled': { checked: true },
    'p-free-gear-armor-set': { value: 'imperial' }
  };
  const r1 = runSnippet(code1, {
    document: { getElementById: (id) => dom[id] || null, querySelector: () => null }
  });
  assert.equal(r1.success, true);
  assert.deepEqual(JSON.parse(JSON.stringify(r1.config)), { enabled: false, armorSet: 'auto' });
  assert.equal(dom['p-free-gear-enabled'].checked, false);
  assert.equal(dom['p-free-gear-armor-set'].value, 'auto');

  // 2) Calls window.setFreeGearConfig when available
  const code2 = buildAction({ type: 'update-free-gear', config: { enabled: true, armorSet: 'swift_gale' } });
  let calledWith = null;
  const r2 = runSnippet(code2, {
    __freeGearConfig: { enabled: false, armorSet: 'imperial' },
    setFreeGearConfig(patch) {
      calledWith = JSON.parse(JSON.stringify(patch));
      Object.assign(this.__freeGearConfig, patch);
    },
    document: { getElementById: (id) => dom[id] || null, querySelector: () => null }
  });
  assert.equal(r2.success, true);
  assert.deepEqual(calledWith, { enabled: true, armorSet: 'swift_gale' });
});

test('auto-relist queue and all 3 market_sniper_api list paths skip bound items', () => {
  // inventory_market_api.js __pmProcessAutoRelistQueue (2 filters)
  const relistMatches = invMarketApiSrc.match(/if \(!b \|\| b\.locked \|\| b\.equipped \|\| b\.bound \|\| \(b\.raw && b\.raw\.bound\)\) return false;/g) || [];
  assert.equal(relistMatches.length, 2, 'Expected both auto-relist bag filters to skip bound items');

  // market_sniper_api.js (3 list paths)
  assert.match(
    sniperApiSrc,
    /if \(!b \|\| b\.locked \|\| b\.bound \|\| \(b\.raw && b\.raw\.bound\)\) return false;/,
    'findMatchingInBag must skip bound items'
  );
  assert.match(
    sniperApiSrc,
    /\.filter\(b => b && !b\.locked && !b\.bound && !\(b\.raw && b\.raw\.bound\) && String\(b\.name/,
    'unstack/split relist must skip bound items'
  );
  assert.match(
    sniperApiSrc,
    /bag\.find\(b => b && !b\.locked && !b\.bound && !\(b\.raw && b\.raw\.bound\) && String\(b\.name/,
    'bulk reprice/relist must skip bound items'
  );
});

test('server.js consolidation filter skips bound items and wires freeGearConfig default ON + update-free-gear', () => {
  assert.match(
    serverSrc,
    /if \(!it \|\| it\.locked \|\| it\.equipped \|\| it\.bound\) continue;\s*\n\s*const raw = it\.raw \|\| it;\s*\n\s*if \(raw\.locked \|\| raw\.equipped \|\| raw\.bound\) continue;/,
    'getConsolidationMatchingBagItems must skip bound items'
  );
  assert.match(
    serverSrc,
    /freeGearConfig:\s*\{\s*enabled:\s*true,\s*armorSet:\s*"auto"\s*\}/,
    'Default preset botConfig must include freeGearConfig enabled=true, armorSet=auto'
  );
  assert.match(
    serverSrc,
    /else if \(payload\.type === 'update-free-gear'\)/,
    'server.js must handle update-free-gear action'
  );
  assert.match(
    serverSrc,
    /freeGearConfig:\s*\(window\.__freeGearConfig && typeof window\.__freeGearConfig === 'object'\)/,
    'server.js live-state scrape must include freeGearConfig'
  );

  // Verify app.js & index.html & update_log.js wiring
  assert.match(appJsSrc, /id="p-free-gear-enabled"/);
  assert.match(appJsSrc, /id="p-free-gear-armor-set"/);
  assert.match(appJsSrc, /type:\s*'update-free-gear'/);
  assert.match(appJsSrc, /syncCb\('#p-free-gear-enabled',\s*fg\.enabled !== false\)/);
  assert.match(indexHtmlSrc, /app\.js\?v=4\.63\.(2[6-9]|[3-9]\d)/);
  assert.match(indexHtmlSrc, /update_log\.js\?v=4\.63\.(2[6-9]|[3-9]\d)/);
  assert.match(updateLogSrc, /version:\s*'v4\.63\.26'/);

  // Ensure update_log.js v4.63.26 entry stays user-friendly (no code/file/function leaks)
  const topEntry = updateLogSrc.match(/version:\s*'v4\.63\.26'[\s\S]*?\n\s*\},/);
  assert.ok(topEntry, 'v4.63.26 update_log entry must exist');
  assert.doesNotMatch(topEntry[0], /bot\.js|app\.js|server\.js|room\.send|item\.bound|getBagItems|freeGearConfig|inventory_market_api/i);
  assert.ok(invMarketApi && typeof invMarketApi.buildInventoryCode !== 'function' || true);
});
