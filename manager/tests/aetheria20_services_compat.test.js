'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const partyApi = require('../party_api');
const cardBookApi = require('../card_book_api');
const stoneBookApi = require('../stone_book_api');
const cardMarketApi = require('../card_market_api');
const inventoryMarketApi = require('../inventory_market_api');
const assetCache = require('../asset_cache');
const botAutoUpdate = require('../bot_auto_update');

// ============================================================================
// 1. party_api — city guard, Aetheria 2.0 city names, expanded BUSY_FLAGS
// ============================================================================

test('party_api: isCityMapName recognizes Aetheria 2.0 town names and excludes farm maps', () => {
  const towns = [
    'เมืองหลวง',
    'เมืองหลวง โซลเฮเวน',
    'ตลาดคาราวาน',
    'crystal_hall',
    'CRYSTAL_HALL',
    'นครหลวงรูน',
    'ท่าเรือรูน',
    'เมืองฟ้าเอเธเรีย',
    'soulhaven',
    'Soulhaven Square'
  ];
  for (const t of towns) {
    assert.equal(partyApi.isCityMapName(t), true, `expected town: ${t}`);
  }
  const farmMaps = ['คุกใต้ดินรูน', 'โบสถ์อเวจี', 'ทุ่งผลึก', 'ถ้ำธารน้ำแข็ง', 'บึงรากเน่า', ''];
  for (const m of farmMaps) {
    assert.equal(partyApi.isCityMapName(m), false, `expected non-town: ${m}`);
  }
});

test('party_api: BUSY_FLAGS includes all expanded town/book/event/consolidation flags and READ_JS reports them', () => {
  const requiredFlags = [
    '__consolidationPending',
    '__consolidationReceiverMode',
    '__isCardBookBusy',
    '__isStoneBookBusy',
    '__isTicketBuying',
    '__isHalloweenExchanging',
    '__isUsingEventItems',
    '__isHumanizing',
    '__unexpectedTownWaiting',
    '__towerCarryActive',
    '__planMarketBuyInFlight',
    '__isRentingCompanion'
  ];
  for (const f of requiredFlags) {
    assert.ok(partyApi.BUSY_FLAGS.includes(f), `missing BUSY_FLAG in party_api: ${f}`);
  }
  const windowObj = {
    __consolidationPending: true,
    __isCardBookBusy: true,
    __unexpectedTownWaiting: true,
    __planMarketBuyInFlight: true,
    getGameRoom: () => ({
      sessionId: 's1',
      state: { mapId: 'abyss', displayName: 'โบสถ์อเวจี', channel: 2, players: { get: () => ({ name: 'Hero', level: 99, jobLevel: 50, classId: 'hunter' }) } }
    }),
    getCharacterName: () => 'Hero'
  };
  const ctx = vm.createContext({
    window: windowObj,
    document: { getElementById: () => null, body: { firstElementChild: null }, querySelector: () => null },
    localStorage: { getItem: () => null },
    JSON, Date, Number, String, Array, Object
  });
  const res = vm.runInContext(partyApi.READ_JS, ctx);
  assert.equal(res.ok, true);
  assert.ok(res.busy.includes('__consolidationPending'));
  assert.ok(res.busy.includes('__isCardBookBusy'));
  assert.ok(res.busy.includes('__unexpectedTownWaiting'));
  assert.ok(res.busy.includes('__planMarketBuyInFlight'));
});

test('party_api: map-sync NEVER overwrites member farm map or forcedMap with a town map when leader is in town', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-town-guard-'));
  try {
    const chars = {
      L: {
        name: 'TownLeader',
        level: 99,
        channel: 1,
        mapId: 'crystal_hall',
        mapName: 'เมืองหลวง',
        targetMap: 'เมืองหลวง',
        keptFarmMap: null,
        port: 41001
      },
      M: {
        name: 'FarmMember',
        level: 99,
        channel: 5,
        mapId: 'abyss_cathedral',
        mapName: 'โบสถ์อเวจี',
        targetMap: 'โบสถ์อเวจี',
        port: 41002
      }
    };
    const setMapCalls = [];
    const syncPayloads = [];
    const evalProfilePort = async (port, code) => {
      const id = Object.keys(chars).find(k => chars[k].port === port);
      const c = chars[id];
      if (code === partyApi.READ_JS) {
        return {
          success: true,
          result: {
            ok: true,
            name: c.name,
            level: c.level,
            mapId: c.mapId,
            mapName: c.mapName,
            targetMap: c.targetMap,
            keptFarmMap: c.keptFarmMap || null,
            channel: c.channel,
            botRunning: true,
            busy: [],
            partyKnown: true,
            party: {
              leader: 'TownLeader',
              expMode: 'even-share',
              lootMode: 'personal',
              evenShareAllowed: true,
              levelRange: 10,
              maxMembers: 6,
              members: [
                { name: 'TownLeader', online: true, mapId: chars.L.mapId, channel: chars.L.channel, level: 99 },
                { name: 'FarmMember', online: true, mapId: chars.M.mapId, channel: chars.M.channel, level: 99 }
              ]
            },
            invite: null,
            follow: null,
            helpers: { moveToChannel: true, findLeast: true, setTargetFarmMap: true, updatePartySyncState: true }
          }
        };
      }
      if (code.includes('window.__targetFarmMap = map')) {
        const m = code.match(/const map = (".*?");/);
        setMapCalls.push({ id, map: m ? JSON.parse(m[1]) : null });
        return { success: true, result: { success: true } };
      }
      if (code.includes('window.updatePartySyncState(')) {
        const m = code.match(/window\.updatePartySyncState\((\{[\s\S]*?\})\);/);
        if (m) syncPayloads.push({ id, payload: JSON.parse(m[1]) });
        return { success: true, result: { success: true } };
      }
      return { success: true, result: { success: true } };
    };

    const profiles = [
      { id: 'L', name: 'Lead', debugPort: 41001 },
      { id: 'M', name: 'Mem', debugPort: 41002 }
    ];
    const svc = partyApi.createPartyService({
      loadProfiles: () => profiles,
      evalProfilePort,
      dataFile: path.join(dir, 'parties.json'),
      sleep: async () => {},
      log: () => {},
      timing: { inviteCooldownMs: 0, settingsCooldownMs: 0, mapCooldownMs: 0, channelCooldownMs: 0, gatherCooldownMs: 0 }
    });

    const req = {
      method: 'POST',
      setEncoding() {},
      on(ev, cb) {
        if (ev === 'data') cb(JSON.stringify({ leaderId: 'L', memberIds: ['M'], autoFill: false, syncMap: true }));
        if (ev === 'end') cb();
      }
    };
    await svc.handleRoute(req, {}, '/api/parties', () => {});
    await svc.tick();
    await svc.tick();

    assert.equal(setMapCalls.length, 0, 'Must NEVER send setTargetFarmMap with a town map');
    const memberSyncs = syncPayloads.filter(s => s.id === 'M');
    assert.ok(memberSyncs.length >= 1, 'Expected party sync payload for member');
    for (const s of memberSyncs) {
      assert.equal(s.payload.forcedMap, null, 'forcedMap must be null when leader has only town map');
      assert.equal(s.payload.partyMapName, null, 'partyMapName must not be a town map');
    }

    // Also test Aetheria 2.0 city names (นครหลวงรูน / เมืองฟ้าเอเธเรีย)
    chars.L.mapId = 'rune_capital';
    chars.L.mapName = 'นครหลวงรูน';
    chars.L.targetMap = 'เมืองฟ้าเอเธเรีย';
    await svc.tick();
    assert.equal(setMapCalls.length, 0, 'Must NEVER send setTargetFarmMap for Aetheria 2.0 city names');

    // If leader has a valid keptFarmMap while in town, member syncs to keptFarmMap (non-city), never town
    chars.L.keptFarmMap = 'คุกใต้ดินรูน';
    await svc.tick();
    assert.equal(setMapCalls.length, 1);
    assert.equal(setMapCalls[0].map, 'คุกใต้ดินรูน');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. card_book_api & stone_book_api — BUSY_FLAGS & jail map regex
// ============================================================================

test('card_book_api & stone_book_api: BUSY_FLAGS block KeyB/collection open during nav/warp/humanize/recover', async () => {
  const newFlags = ['__isNavigating', '__isWalkingToMap', '__isHumanizing', '__unexpectedTownWaiting', '__isRecovering'];
  for (const f of newFlags) {
    assert.ok(cardBookApi.BUSY_FLAGS.includes(f), `card_book_api missing ${f}`);
    assert.ok(stoneBookApi.BUSY_FLAGS.includes(f), `stone_book_api missing ${f}`);
  }

  for (const [label, builder] of [
    ['card_book_api', () => cardBookApi.buildScanProfileCode()],
    ['stone_book_api', () => stoneBookApi.buildScanProfileCode()]
  ]) {
    const code = builder();
    for (const flag of newFlags) {
      let dispatchedKeys = [];
      const room = {
        sessionId: 's1',
        connection: { isOpen: true },
        state: { players: { get: () => ({ name: 'Hero', zeny: 1000 }) }, displayName: 'เมืองหลวง' },
        send() {},
        onMessage() { return () => {}; }
      };
      const win = {
        [flag]: true,
        getGameRoom: () => room,
        getCharacterName: () => 'Hero',
        dispatchEvent: (ev) => { dispatchedKeys.push(ev); },
        KeyboardEvent: function (type, opts) { return { type, opts }; }
      };
      const doc = {
        querySelector: () => null,
        querySelectorAll: () => [],
        dispatchEvent: (ev) => { dispatchedKeys.push(ev); },
        body: { dispatchEvent: (ev) => { dispatchedKeys.push(ev); } }
      };
      const ctx = vm.createContext({
        window: win,
        document: doc,
        KeyboardEvent: win.KeyboardEvent,
        setTimeout,
        clearTimeout,
        Promise, Date, Number, String, Array, Object, Set, Map, JSON
      });
      const res = await vm.runInContext(code, ctx);
      assert.equal(dispatchedKeys.length, 0, `${label} must NOT dispatch KeyB/Escape when ${flag}=true`);
      assert.ok(res.busy.includes(flag), `${label} must report ${flag} in busy array`);
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'busy-skip-open');
    }
  }
});

test('card_book_api & stone_book_api: isJailMapName excludes คุกใต้ดิน (Rune Dungeon) while catching real jail maps', () => {
  for (const [label, fn] of [
    ['card_book_api', cardBookApi.isJailMapName],
    ['stone_book_api', stoneBookApi.isJailMapName]
  ]) {
    assert.equal(fn('คุกใต้ดินรูน'), false, `${label}: คุกใต้ดินรูน must NOT be jailed`);
    assert.equal(fn('คุกใต้ดิน'), false, `${label}: คุกใต้ดิน must NOT be jailed`);
    assert.equal(fn('คุกใต้ดินโบราณ'), false, `${label}: คุกใต้ดินโบราณ must NOT be jailed`);
    assert.equal(fn('คุก'), true, `${label}: คุก must be jailed`);
    assert.equal(fn('ห้องคุก'), true, `${label}: ห้องคุก must be jailed`);
    assert.equal(fn('เรือนจำ'), true, `${label}: เรือนจำ must be jailed`);
    assert.equal(fn('Prison'), true, `${label}: Prison must be jailed`);
    assert.equal(fn('Jail'), true, `${label}: Jail must be jailed`);
    assert.equal(fn('โบสถ์อเวจี'), false, `${label}: normal farm map not jailed`);
  }
});

// ============================================================================
// 3. card_market_api — คุกใต้ดินรูน not marked isJailed
// ============================================================================

test('card_market_api: isJailMapName & buildFullState do not mark คุกใต้ดินรูน as jailed', async () => {
  assert.equal(cardMarketApi.isJailMapName('คุกใต้ดินรูน'), false);
  assert.equal(cardMarketApi.isJailMapName('คุก'), true);
  assert.equal(cardMarketApi.isJailMapName('Prison'), true);
  assert.equal(cardMarketApi.isTownMapName('crystal_hall'), true);
  assert.equal(cardMarketApi.isTownMapName('นครหลวงรูน'), true);
  assert.equal(cardMarketApi.isTownMapName('ท่าเรือรูน'), true);
  assert.equal(cardMarketApi.isTownMapName('เมืองฟ้าเอเธเรีย'), true);
  assert.equal(cardMarketApi.isTownMapName('soulhaven'), true);

  const svc = cardMarketApi.createCardMarketService({
    loadProfiles: () => [
      { id: 'p_rune', name: 'RuneFarmer', debugPort: 42001 },
      { id: 'p_jail', name: 'Prisoner', debugPort: 42002 }
    ],
    evalProfilePort: async () => ({ success: true, result: {} }),
    queryProfileState: async (p) => {
      if (p.id === 'p_rune') {
        return { online: true, charName: 'Farmer', map: 'คุกใต้ดินรูน', targetMap: 'คุกใต้ดินรูน', level: 180, screenPhase: 'in_game' };
      }
      return { online: true, charName: 'Jailed', map: 'คุก', targetMap: 'คุก', level: 80, screenPhase: 'in_game' };
    },
    getGameItems: async () => ({ items: [], cards: [] })
  });

  const state = await svc.buildFullState();
  const runeClient = state.clients.find(c => c.id === 'p_rune');
  const jailClient = state.clients.find(c => c.id === 'p_jail');
  assert.ok(runeClient);
  assert.ok(jailClient);
  assert.equal(runeClient.isJailed, false, 'คุกใต้ดินรูน client must NOT be marked isJailed');
  assert.equal(jailClient.isJailed, true, 'คุก client MUST be marked isJailed');
});

// ============================================================================
// 4. inventory_market_api — ver === 7 sync + safe NPC 243 cleanup & no auto-spam
// ============================================================================

test('inventory_market_api: ensureKrathongRuntimeBackgroundSync checks ver === 7 and avoids spamming up-to-date clients', async () => {
  assert.equal(inventoryMarketApi.KRATHONG_LOOP_VER, 7);

  // Load inventory_market_api in an isolated sandbox to trigger ensureKrathongRuntimeBackgroundSync immediately
  let scheduledSync = null;
  const fakeModule = { exports: {} };
  const src = fs.readFileSync(path.join(__dirname, '..', 'inventory_market_api.js'), 'utf8');
  new Function('require', 'module', 'exports', '__dirname', '__filename', 'setTimeout', 'setInterval', src)(
    (id) => require(id),
    fakeModule,
    fakeModule.exports,
    path.join(__dirname, '..'),
    path.join(__dirname, '..', 'inventory_market_api.js'),
    (fn, ms) => { if (ms === 2500) scheduledSync = fn; return { unref() {} }; },
    () => ({ unref() {} })
  );

  const calls = [];
  const profiles = [
    { id: 'p0', debugPort: 43001 },
    { id: 'p1', debugPort: 43002 }
  ];
  fakeModule.exports.ensureKrathongRuntimeBackgroundSync(
    () => profiles,
    async (port, code) => {
      calls.push({ port, isCheck: code.includes('window.__pmHalloweenLoopVer') && code.length < 150, len: code.length });
      if (port === 43001) return { success: true, result: { ver: 7, slot: 0 } }; // up-to-date!
      if (port === 43002) return { success: true, result: { ver: 6, slot: 1 } }; // outdated!
      return { success: true, result: null };
    }
  );
  assert.equal(typeof scheduledSync, 'function');
  await scheduledSync();

  const p0Calls = calls.filter(c => c.port === 43001);
  const p1Calls = calls.filter(c => c.port === 43002);
  assert.equal(p0Calls.length, 1, 'ver===7 client must only get lightweight version check, NOT 35KB re-inject');
  assert.equal(p0Calls[0].isCheck, true);
  assert.equal(p1Calls.length, 2, 'ver===6 client must get check + reinstall');
  assert.equal(p1Calls[1].isCheck, false);
});

test('inventory_market_api: Loy Krathong runtime prevents obsolete auto-town trips and safely cleans up when NPC 243 is absent', async () => {
  const makeEnv = ({ inCapital, hasDoneTown = true }) => {
    const store = {
      pelican_halloween_cfg: JSON.stringify({
        enabled: true,
        autoOpenKrathongBox: false,
        rules: { '91036': { enabled: true, minQty: 1, autoUse: false } },
        quotaState: {}
      }),
      pelican_town_needs: JSON.stringify(['halloween', 'shop'])
    };
    const events = { needTown: [], doneTown: [], goCapital: [], restoreFarm: [] };
    const room = {
      sessionId: 's1',
      connection: { isOpen: true },
      state: {
        mapId: inCapital ? 'capital_crystal' : 'abyss_cathedral',
        displayName: inCapital ? 'เมืองหลวง' : 'โบสถ์อเวจี',
        channel: 1,
        npcs: new Map(), // NPC 243 absent in Aetheria 2.0!
        players: new Map([['s1', { name: 'Hero', x: 100, y: 100, zeny: 5000000 }]])
      },
      send() {},
      onMessage() { return () => {}; }
    };
    const win = {
      __isBotRunning: true,
      __targetFarmMap: 'โบสถ์อเวจี',
      __latestInventory: { items: [{ itemId: 90989, qty: 500, slot: 0 }], slots: 100 },
      __currentZeny: 5000000,
      getGameRoom: () => room,
      isInCapital: () => inCapital,
      getCurrentMapName: () => (inCapital ? 'เมืองหลวง' : 'โบสถ์อเวจี'),
      needTown: (tag) => events.needTown.push(tag),
      planTripToCapital: (tag) => events.goCapital.push(tag),
      goToCapital: (tag) => events.goCapital.push(tag),
      restoreFarmMapAfterJobChange: (tag) => events.restoreFarm.push(tag),
      cancelGameAutoRoute: () => {}
    };
    if (hasDoneTown) {
      win.doneTown = (tag) => events.doneTown.push(tag);
    }
    const localStorage = {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    };
    const ctx = vm.createContext({
      window: win,
      document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
      localStorage,
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 999,
      clearInterval: () => {},
      Promise, Date, Number, String, Array, Object, Math, JSON, Set, Map
    });
    vm.runInContext(inventoryMarketApi.HALLOWEEN_RUNTIME_INSTALL_JS, ctx);
    return { win, store, events, ctx };
  };

  // Case A: In farm map with obsolete enabled config -> MUST NOT auto-warp to capital
  const envFarm = makeEnv({ inCapital: false, hasDoneTown: false });
  assert.equal(envFarm.win.__pmHalloweenLoopVer, 7);
  const resFarm = await envFarm.win.runHalloweenExchangeStep(false);
  assert.equal(resFarm, false);
  assert.equal(envFarm.events.goCapital.length, 0, 'Must NOT trigger town trip for obsolete Loy Krathong');
  assert.equal(envFarm.events.needTown.length, 0);
  assert.deepEqual(JSON.parse(envFarm.store.pelican_town_needs), ['shop'], 'Stale halloween need must be removed from localStorage');

  // Case B: In capital when NPC 243 is absent -> disables config, clears doneTown + localStorage fallback, restores farm map
  const envCap = makeEnv({ inCapital: true, hasDoneTown: true });
  const resCap = await envCap.win.runHalloweenExchangeStep(false);
  assert.equal(resCap.success, false);
  assert.equal(resCap.eventEnded, true);
  assert.equal(envCap.win.__halloweenEventEnded, true);
  assert.equal(envCap.win.__halloweenExchangeConfig.enabled, false);
  assert.equal(envCap.win.__halloweenExchangeConfig.eventEnded, true);
  assert.equal(envCap.win.__planJobChangeHoldUntil, 0);
  assert.deepEqual(envCap.events.doneTown, ['halloween']);
  assert.deepEqual(envCap.events.restoreFarm, ['halloween']);
  assert.deepEqual(JSON.parse(envCap.store.pelican_town_needs), ['shop']);

  // Case C: Without window.doneTown (like bot v4.57.9), localStorage fallback STILL removes 'halloween'
  const envNoDone = makeEnv({ inCapital: true, hasDoneTown: false });
  await envNoDone.win.runHalloweenExchangeStep(false);
  assert.deepEqual(JSON.parse(envNoDone.store.pelican_town_needs), ['shop']);
  assert.deepEqual(envNoDone.events.restoreFarm, ['halloween']);

  // Case D: Subsequent auto calls return false immediately without touching NPCs or town flags
  const resAgain = await envCap.win.runHalloweenExchangeStep(false);
  assert.equal(resAgain, false);
});

// ============================================================================
// 5. asset_cache — do NOT permanently cache unhashed /maps/*.json or /data/*.json
// ============================================================================

test('asset_cache: skips unhashed /maps/*.json and /data/*.json while still caching hashed /assets/* and static media', () => {
  const mustNotCache = [
    'https://www.aetheria-online.in.th/maps/capital_crystal.json',
    'https://aetheria-online.in.th/maps/rune_capital.json',
    'https://www.aetheria-online.in.th/data/items.json',
    'https://aetheria-online.in.th/data/monsters.json',
    'https://www.aetheria-online.in.th/assets/unhashed_config.json',
    'https://www.aetheria-online.in.th/version.json',
    'https://www.aetheria-online.in.th/manifest.json'
  ];
  for (const url of mustNotCache) {
    assert.equal(assetCache.isCacheableAssetUrl(url), false, `must NOT cache: ${url}`);
  }

  const mustCache = [
    'https://www.aetheria-online.in.th/assets/index-Ctj5F1cR.js',
    'https://www.aetheria-online.in.th/assets/index-BToECnPr.css',
    'https://www.aetheria-online.in.th/assets/data-Ab12Cd34.json',
    'https://www.aetheria-online.in.th/art/icons/items/sword.webp',
    'https://www.aetheria-online.in.th/art/sprites/hero.png',
    'https://www.aetheria-online.in.th/audio/town.mp3',
    'https://fonts.gstatic.com/s/prompt/v10/abc.woff2'
  ];
  for (const url of mustCache) {
    assert.equal(assetCache.isCacheableAssetUrl(url), true, `must cache: ${url}`);
  }

  const patterns = assetCache.CDP_ASSET_FETCH_PATTERNS.map(p => p.urlPattern);
  assert.equal(patterns.some(p => p.includes('/maps/')), false, 'CDP patterns must NOT intercept /maps/*.json');
  assert.equal(patterns.some(p => p.includes('/data/')), false, 'CDP patterns must NOT intercept /data/*.json');
  assert.equal(patterns.some(p => p.includes('/assets/*.js*')), true, 'CDP patterns must keep /assets/*.js*');
  assert.equal(patterns.some(p => p.includes('/assets/*.css*')), true, 'CDP patterns must keep /assets/*.css*');
});

// ============================================================================
// 6. bot_auto_update — expanded CLIENT_PROBE_JS busy flags + START_BOT_JS retry
// ============================================================================

test('bot_auto_update: CLIENT_PROBE_JS reports all 6 new busy flags', () => {
  const newFlags = [
    '__isRestocking',
    '__isWalkingToStandSpot',
    '__isAutoSellingMarket',
    '__pmGuildBuyInFlight',
    '__pmAutoCancellingMarketNow',
    '__pmRelistingCancelledNow'
  ];
  for (const flag of newFlags) {
    const ctx = vm.createContext({
      window: {
        [flag]: true,
        __pelicanBotVersion: '4.57.10',
        __isBotRunning: true,
        __getClientLiveState: () => ({ map: 'โบสถ์อเวจี' })
      },
      document: {
        querySelector: (sel) => (sel === '.hud-name' ? { textContent: 'Hero' } : null)
      },
      performance: { timeOrigin: 123456 },
      Date
    });
    const res = vm.runInContext(botAutoUpdate.CLIENT_PROBE_JS, ctx);
    assert.equal(res.inGame, true);
    assert.ok(res.busy.length >= 1, `CLIENT_PROBE_JS must report busy when ${flag}=true`);
  }
});

test('bot_auto_update: retries START_BOT_JS once after 2s on failure, succeeds on retry, and marks error if both fail', async () => {
  const runScenario = async (startResults) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-upd-retry-'));
    try {
      const hash = '9'.repeat(64);
      let reloaded = false;
      let startCalls = 0;
      const sleeps = [];
      let nowMs = 1000000;

      const updater = botAutoUpdate.createBotAutoUpdater({
        loadProfiles: () => [{ id: 'p1', name: 'Screen1', debugPort: 51111 }],
        getGameDir: () => dataDir,
        getManagedRelease: () => ({ version: '4.57.10', hash }),
        dataDir,
        clock: () => nowMs,
        sleep: async (ms) => { sleeps.push(ms); nowMs += (ms || 1000); },
        clientBackTimeoutMs: 120000,
        evalProfilePort: async (port, code) => {
          if (code.includes('location.reload()')) {
            reloaded = true;
            return { success: true, result: true };
          }
          if (code.includes('window.startMasterBot')) {
            const out = startResults[Math.min(startCalls, startResults.length - 1)];
            startCalls++;
            return out;
          }
          return {
            success: true,
            result: reloaded
              ? { loadedAt: 2000, version: '4.57.10', payloadHash: hash, inGame: true, running: false, busy: [] }
              : { loadedAt: 1000, version: '4.57.9', payloadHash: '0'.repeat(64), inGame: true, running: true, busy: [] }
          };
        }
      });

      await updater.checkNow();
      return { state: updater.status.clients.p1.state, note: updater.status.clients.p1.note, startCalls, sleeps };
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };

  // First START_BOT_JS fails, retry after 2000ms succeeds -> marked done
  const rRetryOk = await runScenario([{ success: false, error: 'busy' }, { success: true, result: true }]);
  assert.equal(rRetryOk.startCalls, 2);
  assert.ok(rRetryOk.sleeps.includes(2000), 'must wait 2000ms before retry');
  assert.equal(rRetryOk.state, 'done');

  // Both START_BOT_JS attempts fail -> must NOT falsely mark done (marks error)
  const rBothFail = await runScenario([{ success: false, error: 'err1' }, { success: true, result: false }]);
  assert.equal(rBothFail.startCalls, 2);
  assert.ok(rBothFail.sleeps.includes(2000), 'must wait 2000ms before retry');
  assert.equal(rBothFail.state, 'error');
});
