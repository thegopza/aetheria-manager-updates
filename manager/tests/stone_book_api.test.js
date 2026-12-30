'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');

const {
  createStoneBookService,
  BOOK_STAT_GROUPS,
  EMPTY_STAT_FILTER_MSG,
  BUSY_FLAGS,
  sanitizeSettings,
  sanitizeProfileEntry,
  resolveEffectiveFilter,
  formatBonusText,
  stoneMatchesStatFilter,
  computeStoneBookStats,
  buildStatCatalog,
  findBagEligibleStoneSlots,
  pickBestStoneListing,
  selectCandidateStones,
  buildScanProfileCode,
  buildDepositAndBuyCode
} = require('../stone_book_api');

function makeTempConfigFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stone-book-test-'));
  return { dir, file: path.join(dir, 'stone_book_config.json') };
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

function makeSampleAlbum() {
  return {
    families: [
      {
        id: 'projectile',
        thai: 'ชุดสกิลยิง',
        perStone: [{ stat: 'MELEE_ATTACK', value: 2 }],
        setBonus: [{ stat: 'RANGE_DAMAGE_PERCENT', value: 3 }],
        complete: false,
        stones: [
          { id: 'chain', name: 'Chain', thai: 'ลูกโซ่', registered: true },
          { id: 'split', name: 'Split', thai: 'แตกกระจาย', registered: false },
          { id: 'pierce', name: 'Pierce', thai: 'ทะลวง', registered: false }
        ]
      },
      {
        id: 'spell',
        thai: 'ชุดเวท',
        perStone: [{ stat: 'MAGIC_ATTACK', value: 3 }],
        setBonus: [{ stat: 'MATK_PERCENT', value: 5 }],
        complete: true,
        stones: [
          { id: 'echo', name: 'Echo', thai: 'ก้อง', registered: true },
          { id: 'nova', name: 'Nova', thai: 'โนวา', registered: true }
        ]
      },
      {
        id: 'ranger',
        thai: 'ชุดนักแม่นธนู',
        world3: true,
        perStone: [{ stat: 'CRI', value: 1 }],
        setBonus: [{ stat: 'RESIST_ELEMENT_FIRE', value: 4 }],
        complete: false,
        stones: [
          { id: 'hawk-focus', name: 'Hawk Focus', thai: 'สมาธิเหยี่ยว', registered: false },
          { id: 'quiver-rain', name: 'Quiver Rain', thai: 'ฝนธนู', registered: false }
        ]
      }
    ],
    allComplete: true,
    allBonus: [{ stat: 'MAXHP', value: 100 }],
    world3: {
      allComplete: true,
      allBonus: [{ stat: 'VS_BOSS', value: 2 }]
    }
  };
}

function createFakeGameEnv({
  collection,
  stoneAlbumOnly = false,
  bagItems = [],
  zeny = 5000000,
  searchListingsByStoneId = {},
  serverNow = Date.now(),
  onBuy = null,
  onCollect = null,
  onRegister = null,
  busyFlags = {},
  mountCollectionWindowOnKeyB = true,
  keybindsJson = null,
  hideWinClose = false
}) {
  const events = {
    sent: [],
    pauseCount: 0,
    resumeCount: 0,
    keyBDispatched: 0,
    winKeyEvents: [],
    winCloseClicked: 0,
    collectionUnsubCount: 0,
    collectionSubCount: 0
  };

  const listeners = new Map();
  let winOpen = false;
  let activeCollection = collection ? JSON.parse(JSON.stringify(collection)) : null;
  let currentBag = JSON.parse(JSON.stringify(bagItems));
  let currentZeny = zeny;

  const emit = (type, payload) => {
    const arr = listeners.get(type) || [];
    for (const fn of arr.slice()) fn(payload);
  };

  const markRegistered = (stoneId) => {
    const album = activeCollection && activeCollection.stoneAlbum ? activeCollection.stoneAlbum : activeCollection;
    if (!album || !Array.isArray(album.families)) return;
    for (const f of album.families) {
      let allReg = true;
      for (const s of (f.stones || [])) {
        if (s.id === stoneId) s.registered = true;
        if (!s.registered) allReg = false;
      }
      if (f.stones && f.stones.length > 0 && allReg) f.complete = true;
    }
  };

  const room = {
    sessionId: 'sess_1',
    roomId: 'room_1',
    connection: { isOpen: true },
    state: {
      players: new Map([['sess_1', { name: 'StoneHero', zeny: currentZeny }]])
    },
    onMessage(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
      if (type === 'collection') events.collectionSubCount++;
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (type === 'collection') events.collectionUnsubCount++;
        const list = listeners.get(type) || [];
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    send(type, payload) {
      events.sent.push({
        type,
        payload: payload === undefined ? undefined : JSON.parse(JSON.stringify(payload)),
        isStoneBookBusy: Boolean(sandbox.window.__isStoneBookBusy),
        planMarketBuyInFlight: Boolean(sandbox.window.__planMarketBuyInFlight),
        sniperPaused: sandbox.window.__sniperPauseDepth > 0
      });

      if (type === 'market' && payload && payload.op === 'search') {
        const sid = String((payload.filters && payload.filters.stoneIds && payload.filters.stoneIds[0]) || '');
        const list = searchListingsByStoneId[sid] || [];
        setTimeout(() => {
          emit('market_results', { now: serverNow, listings: list, total: list.length, page: 0, pageSize: 20 });
        }, 5);
      } else if (type === 'market' && payload && payload.op === 'buy') {
        setTimeout(() => {
          if (typeof onBuy === 'function') {
            const res = onBuy(payload, {
              getZeny: () => currentZeny,
              setZeny: v => { currentZeny = v; sandbox.window.__currentZeny = v; },
              getBag: () => currentBag,
              emit
            });
            if (res === false) return;
          } else {
            currentZeny -= Number(payload.price) || 0;
            sandbox.window.__currentZeny = currentZeny;
          }
          emit('market_done', { ok: true, op: 'buy' });
        }, 5);
      } else if (type === 'market' && payload && payload.op === 'collect_all') {
        setTimeout(() => {
          if (typeof onCollect === 'function') {
            onCollect({
              getBag: () => currentBag,
              setBag: b => { currentBag = b; sandbox.window.__latestInventory = { items: b }; },
              emit
            });
          }
        }, 5);
      } else if (type === 'collection_register') {
        setTimeout(() => {
          if (typeof onRegister === 'function') {
            const res = onRegister(payload, {
              getBag: () => currentBag,
              setBag: b => { currentBag = b; sandbox.window.__latestInventory = { items: b }; },
              getCollection: () => activeCollection,
              markRegistered,
              emit
            });
            if (res === false) return;
          } else {
            const idx = currentBag.findIndex(it => Number(it.slot) === Number(payload.slot));
            if (idx >= 0) {
              const it = currentBag[idx];
              if (it.stone && it.stone.id) markRegistered(it.stone.id);
              currentBag.splice(idx, 1);
              sandbox.window.__latestInventory = { items: currentBag };
              emit('collection', JSON.parse(JSON.stringify(activeCollection)));
            }
          }
        }, 5);
      }
    }
  };

  const getSnapFn = () => activeCollection;
  // Ensure String(getSnapFn) matches /\.collection\b/
  const getSnapWrapped = Object.assign(() => activeCollection, { toString: () => '() => window.__fakeStore.collection' });
  const winEl = {
    __reactFiber$abc: {
      memoizedState: {
        queue: { getSnapshot: getSnapWrapped },
        next: null
      },
      return: null,
      child: null,
      sibling: null
    }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    RegExp,
    localStorage: {
      getItem(k) { return k === 'webgame.keybinds' ? keybindsJson : null; }
    },
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    document: {
      activeElement: { tagName: 'BODY' },
      querySelector(sel) {
        if (sel === '.hud-name') return { innerText: 'StoneHero' };
        if (sel === '.collection-window') return winOpen ? winEl : null;
        if (sel === '.collection-window .win-close') {
          if (hideWinClose || !winOpen) return null;
          return {
            click() {
              events.winCloseClicked++;
              winOpen = false;
            }
          };
        }
        if (sel === '.human-check') return null;
        return null;
      }
    },
    window: {
      __fakeStore: { collection: activeCollection },
      __gameRoom: room,
      __currentZeny: currentZeny,
      __latestInventory: { items: currentBag },
      __latestCharacterData: { name: 'StoneHero', zeny: currentZeny },
      __marketFilterConfig: { autoBuy: true, sniperAlert: true },
      __sniperPauseDepth: 0,
      getGameRoom: () => room,
      getLiveInventoryData: () => ({ items: currentBag }),
      getLiveCharacterData: () => ({ name: 'StoneHero', zeny: currentZeny }),
      __getClientLiveState: () => ({ map: 'Prontera' }),
      pauseSniper() {
        events.pauseCount++;
        sandbox.window.__sniperPauseDepth++;
      },
      resumeSniper() {
        events.resumeCount++;
        sandbox.window.__sniperPauseDepth = Math.max(0, sandbox.window.__sniperPauseDepth - 1);
      },
      dispatchEvent(evt) {
        events.winKeyEvents.push({ type: evt.type, key: evt.key, code: evt.code });
        if (evt.code === 'KeyB') {
          events.keyBDispatched++;
          if (mountCollectionWindowOnKeyB) winOpen = true;
        } else if (evt.code === 'Escape' && winOpen) {
          winOpen = false;
        }
        return true;
      }
    }
  };

  if (stoneAlbumOnly && activeCollection && activeCollection.stoneAlbum) {
    sandbox.window.__latestStoneAlbum = JSON.parse(JSON.stringify(activeCollection.stoneAlbum));
  }
  for (const [k, v] of Object.entries(busyFlags)) {
    sandbox.window[k] = v;
  }

  const runCode = (code) => vm.runInNewContext(code, sandbox, { timeout: 10000 });
  return { sandbox, events, runCode, emit, getBag: () => currentBag, getCollection: () => activeCollection };
}

test('sanitizeSettings and sanitizeProfileEntry validate bounds, bagMaxTier, and stat filters', () => {
  const sDefault = sanitizeSettings({});
  assert.equal(sDefault.maxPriceMillion, 0.5);
  assert.equal(sDefault.maxPriceZeny, 500000);
  assert.equal(sDefault.bagMaxTier, 'common');
  assert.equal(sDefault.includeWorld3, true);
  assert.equal(sDefault.filterMode, 'all');
  assert.deepEqual(sDefault.selectedStats, []);

  const sLow = sanitizeSettings({
    maxPriceMillion: 0.05,
    bagMaxTier: 'rare',
    filterMode: 'stats',
    selectedStats: ['atk', 'MATK', 'atk', '', 'cri', ...Array.from({ length: 50 }, (_, i) => `STAT_${i}`)]
  });
  assert.equal(sLow.maxPriceMillion, 0.05);
  assert.equal(sLow.maxPriceZeny, 50000);
  assert.equal(sLow.bagMaxTier, 'rare');
  assert.equal(sLow.filterMode, 'stats');
  assert.equal(sLow.selectedStats.length, 40);
  assert.equal(sLow.selectedStats[0], 'ATK');
  assert.equal(sLow.selectedStats[1], 'MATK');

  const sClamp = sanitizeSettings({ maxPriceMillion: 0.0001, bagMaxTier: 'mythic', filterMode: 'bogus' });
  assert.equal(sClamp.maxPriceMillion, 0.001);
  assert.equal(sClamp.maxPriceZeny, 1000);
  assert.equal(sClamp.bagMaxTier, 'common');
  assert.equal(sClamp.filterMode, 'all');

  assert.equal(sanitizeSettings({ bagMaxTier: 'any' }).bagMaxTier, 'any');
  assert.equal(sanitizeSettings({ bagMaxTier: 'all' }).bagMaxTier, 'any');

  const p1 = sanitizeProfileEntry({ enabled: true, maxPriceMillion: 0.2, filterMode: 'stats', selectedStats: ['matk', 'int'] });
  assert.equal(p1.enabled, true);
  assert.equal(p1.maxPriceMillion, 0.2);
  assert.equal(p1.filterMode, 'stats');
  assert.deepEqual(p1.selectedStats, ['MATK', 'INT']);

  const pInherit = sanitizeProfileEntry({ filterMode: null, selectedStats: null });
  assert.equal(pInherit.filterMode, null);
  assert.equal(pInherit.selectedStats, null);
  assert.deepEqual(resolveEffectiveFilter(pInherit, sLow), { filterMode: 'stats', selectedStats: sLow.selectedStats });
  assert.deepEqual(resolveEffectiveFilter({ filterMode: 'all', selectedStats: ['ATK'] }, sLow), { filterMode: 'all', selectedStats: [] });
});

test('computeStoneBookStats sums perStone*regCount + setBonus + allBonus + world3.allBonus and respects filters', () => {
  const sa = makeSampleAlbum();
  const full = computeStoneBookStats(sa, true, 'all', []);
  assert.equal(full.registeredCount, 3);
  assert.equal(full.totalStones, 7);
  assert.equal(full.missingCount, 4);
  assert.equal(full.filteredMissingCount, 4);
  assert.equal(full.completeFamilies, 1);
  assert.equal(full.totalFamilies, 3);

  const byStat = new Map(full.bonusSummary.map(b => [b.stat, b.value]));
  assert.equal(byStat.get('MELEE_ATTACK'), 2); // projectile 1 reg * 2
  assert.equal(byStat.get('RANGE_DAMAGE_PERCENT'), undefined); // projectile incomplete
  assert.equal(byStat.get('MAGIC_ATTACK'), 6); // spell 2 reg * 3
  assert.equal(byStat.get('MATK_PERCENT'), 5); // spell complete
  assert.equal(byStat.get('MAXHP'), 100); // allBonus
  assert.equal(byStat.get('VS_BOSS'), 2); // world3.allBonus

  const noW3 = computeStoneBookStats(sa, false, 'all', []);
  assert.equal(noW3.totalFamilies, 2);
  assert.equal(noW3.totalStones, 5);
  assert.equal(noW3.missingCount, 2);

  // Stat filter: ATK matches projectile (perStone MELEE_ATTACK + setBonus RANGE_DAMAGE_PERCENT)
  const atkOnly = computeStoneBookStats(sa, true, 'stats', ['ATK']);
  assert.equal(atkOnly.filteredMissingCount, 2);
  assert.deepEqual(atkOnly.filteredMissingStones.map(s => s.id), ['split', 'pierce']);

  // Dynamic prefix via DMG_RED matches ranger (setBonus RESIST_ELEMENT_FIRE)
  const dmgRed = computeStoneBookStats(sa, true, 'stats', ['DMG_RED']);
  assert.equal(dmgRed.filteredMissingCount, 2);
  assert.deepEqual(dmgRed.filteredMissingStones.map(s => s.id), ['hawk-focus', 'quiver-rain']);

  // Direct raw uppercase key match
  assert.equal(stoneMatchesStatFilter([{ stat: 'CUSTOM_FOO', value: 1 }], 'stats', ['CUSTOM_FOO']), true);
  assert.equal(stoneMatchesStatFilter([{ stat: 'CUSTOM_FOO', value: 1 }], 'stats', ['OTHER']), false);

  // FAIL-CLOSED: stats mode with empty selectedStats matches ZERO stones
  const failClosed = computeStoneBookStats(sa, true, 'stats', []);
  assert.equal(failClosed.missingCount, 4);
  assert.equal(failClosed.filteredMissingCount, 0);
  assert.equal(stoneMatchesStatFilter(sa.families[0], 'stats', []), false);

  assert.equal(formatBonusText([{ stat: 'MAGIC_ATTACK', value: 4 }, { stat: 'MAXHP', value: 50 }]), 'MATK +4, Max HP +50');
});

test('buildStatCatalog always returns canonical BOOK_STAT_GROUPS and deduplicates families across profiles', () => {
  const empty = buildStatCatalog([]);
  assert.equal(empty.statGroups.length, BOOK_STAT_GROUPS.length);
  assert.ok(empty.statGroups.every(g => g.count === 0 && Array.isArray(g.families)));

  const sa = makeSampleAlbum();
  const cat = buildStatCatalog([sa, sa]);
  const atk = cat.statGroups.find(g => g.id === 'ATK');
  assert.equal(atk.count, 3); // NOT 6 (deduped across two profiles)
  assert.deepEqual(atk.families, ['projectile']);
  const dmgRed = cat.statGroups.find(g => g.id === 'DMG_RED');
  assert.equal(dmgRed.count, 2);
  assert.deepEqual(dmgRed.families, ['ranger']);
});

test('findBagEligibleStoneSlots strictly rejects variant, locked, bound, expiresAt, refine>0, and high tiers', () => {
  const missing = [{ id: 'split', name: 'Split' }, { id: 'pierce', name: 'Pierce' }];
  const bag = [
    { slot: 1, itemId: 96101, qty: 1, locked: true, stone: { id: 'split', tier: 'common', refine: 0, variant: false } },
    { slot: 2, itemId: 96102, qty: 1, locked: false, stone: { id: 'split', tier: 'common', refine: 0, variant: true } },
    { slot: 3, itemId: 96103, qty: 1, bound: true, stone: { id: 'split', tier: 'common', refine: 0, variant: false } },
    { slot: 4, itemId: 96104, qty: 1, expiresAt: Date.now() + 86400000, stone: { id: 'split', tier: 'common', refine: 0, variant: false } },
    { slot: 5, itemId: 96105, qty: 1, stone: { id: 'split', tier: 'common', refine: 1, variant: false } },
    { slot: 6, itemId: 96106, qty: 1, stone: { id: 'split', tier: 'rare', refine: 0, variant: false } },
    { slot: 7, itemId: 96107, qty: 1, stone: { id: 'pierce', tier: 'epic', refine: 0, variant: false } },
    { slot: 8, itemId: 96108, qty: 1, stone: { id: 'split', tier: 'common', refine: 0, variant: false, corrupted: true } },
    { slot: 9, itemId: 96109, qty: 1, stone: { id: 'split', tier: 'common', refine: 0, variant: false, corrupted: false } }
  ];

  const commonOnly = findBagEligibleStoneSlots(bag, missing, 'common');
  assert.equal(commonOnly.length, 1);
  assert.equal(commonOnly[0].slot, 9); // prefers uncorrupted over corrupted slot 8

  const upToRare = findBagEligibleStoneSlots(bag, missing, 'rare');
  assert.equal(upToRare.length, 1); // pierce is epic, still excluded
  assert.equal(upToRare[0].slot, 9);

  const anyTier = findBagEligibleStoneSlots(bag, missing, 'any');
  assert.equal(anyTier.length, 2);
  assert.deepEqual(anyTier.map(x => x.slot).sort((a, b) => a - b), [7, 9]);
});

test('pickBestStoneListing rejects mine/variant/bound/expiresAt/auction/over-cap and sorts cheapest then cleanest', () => {
  const now = 1_700_000_000_000;
  const listings = [
    { listingId: 1, mine: true, price: 10000, item: { stone: { id: 'split', tier: 'common', refine: 0 } } },
    { listingId: 2, price: 12000, item: { stone: { id: 'split', tier: 'common', refine: 0, variant: true } } },
    { listingId: 3, price: 15000, item: { bound: true, stone: { id: 'split', tier: 'common', refine: 0 } } },
    { listingId: 4, price: 16000, item: { expiresAt: now + 9999, stone: { id: 'split', tier: 'common', refine: 0 } } },
    { listingId: 5, price: 17000, auctionEndsAt: now + 5000, item: { stone: { id: 'split', tier: 'common', refine: 0 } } },
    { listingId: 6, price: 18000, item: { stone: { id: 'other', tier: 'common', refine: 0 } } },
    { listingId: 7, price: 600000, item: { stone: { id: 'split', tier: 'common', refine: 0 } } },
    { listingId: 8, price: 50000, item: { stone: { id: 'split', tier: 'rare', refine: 0 } } },
    { listingId: 9, price: 50000, item: { stone: { id: 'split', tier: 'common', refine: 0, corrupted: true } } },
    { listingId: 10, price: 50000, item: { stone: { id: 'split', tier: 'common', refine: 1, corrupted: false } } },
    { listingId: 11, price: 50000, item: { stone: { id: 'split', tier: 'common', refine: 0, corrupted: false } } }
  ];

  const picked = pickBestStoneListing(listings, 'split', 500000, 1000000, now);
  assert.equal(picked.listingId, 11);
  assert.equal(pickBestStoneListing(listings, 'split', 500000, 40000, now), null);
});

test('selectCandidateStones skips stones in bag and on cooldown, prioritizes non-world3', () => {
  const now = 100000;
  const list = [
    { id: 'hawk-focus', world3: true },
    { id: 'split', world3: false },
    { id: 'pierce', world3: false },
    { id: 'bag-stone', world3: false }
  ];
  const res = selectCandidateStones(list, { pierce: now + 60000 }, now, 5, new Set(['bag-stone']));
  assert.deepEqual(res.map(s => s.id), ['split', 'hawk-focus']);
});

test('VM buildScanProfileCode opens CollectionWindow via KeyB Fiber and closes cleanly', async () => {
  const col = { registered: [94001], cards: [{ itemId: 94001, name: 'Test Card', bonus: [] }], sets: [], stoneAlbum: makeSampleAlbum() };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 3, itemId: 96101, qty: 1, stone: { id: 'split', name: 'Split', tier: 'common', refine: 0, variant: false, corrupted: false } }]
  });
  const res = await env.runCode(buildScanProfileCode());
  assert.equal(res.ok, true);
  assert.equal(res.stoneAlbum.families.length, 3);
  assert.equal(env.events.keyBDispatched, 1);
  assert.equal(env.events.winCloseClicked, 1);
  assert.equal(res.bagItems.length, 1);
  assert.equal(res.bagItems[0].stone.id, 'split');

  // Respects __isCardBookBusy and skips opening window
  const busyEnv = createFakeGameEnv({ collection: col, busyFlags: { __isCardBookBusy: true } });
  const busyRes = await busyEnv.runCode(buildScanProfileCode());
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.reason, 'busy-skip-open');
  assert.equal(busyEnv.events.keyBDispatched, 0);
});

test('VM buildDepositAndBuyCode locks flags, respects stat filter & bagMaxTier on bag deposit', async () => {
  const col = { registered: [], cards: [], sets: [], stoneAlbum: makeSampleAlbum() };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [
      // Common refined +1 -> MUST skip
      { slot: 1, itemId: 96101, qty: 1, stone: { id: 'split', tier: 'common', refine: 1, variant: false } },
      // Variant common -> MUST skip
      { slot: 2, itemId: 96102, qty: 1, stone: { id: 'split', tier: 'common', refine: 0, variant: true } },
      // Rare unrefined -> MUST skip when bagMaxTier === 'common'
      { slot: 3, itemId: 96103, qty: 1, stone: { id: 'pierce', tier: 'rare', refine: 0, variant: false } },
      // Valid common for ranger (world3, CRI) — NOT in allowedStoneIds ['split']
      { slot: 4, itemId: 96104, qty: 1, stone: { id: 'hawk-focus', tier: 'common', refine: 0, variant: false } },
      // Valid common for split
      { slot: 5, itemId: 96105, qty: 1, stone: { id: 'split', tier: 'common', refine: 0, variant: false } }
    ]
  });

  const res = await env.runCode(buildDepositAndBuyCode({
    depositExistingInBag: true,
    bagMaxTier: 'common',
    includeWorld3: true,
    filterMode: 'stats',
    allowedStoneIds: ['split'],
    candidates: [],
    maxPriceZeny: 500000,
    reserveZeny: 200000
  }));

  assert.equal(res.ok, true);
  assert.equal(res.action, 'deposited_from_bag');
  assert.equal(res.stoneId, 'split');
  const regMsg = env.events.sent.find(e => e.type === 'collection_register');
  assert.ok(regMsg);
  assert.equal(regMsg.payload.slot, 5);
  assert.equal(regMsg.isStoneBookBusy, true);
  assert.equal(regMsg.planMarketBuyInFlight, true);
  assert.equal(regMsg.sniperPaused, true);
  assert.equal(env.sandbox.window.__isStoneBookBusy, false);
  assert.equal(env.sandbox.window.__planMarketBuyInFlight, false);
  assert.equal(env.events.pauseCount, 1);
  assert.equal(env.events.resumeCount, 1);
  // 1 persistent cache hook (room.__pmStoneBookHooked) + 1 temporary waitRegisterConfirm listener cleaned up in finally
  assert.equal(env.events.collectionSubCount, 2);
  assert.equal(env.events.collectionUnsubCount, 1);
});

test('VM buildDepositAndBuyCode fail-closes empty stats filter and skips when busy flag active', async () => {
  const col = { registered: [], cards: [], sets: [], stoneAlbum: makeSampleAlbum() };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 1, itemId: 96101, qty: 1, stone: { id: 'split', tier: 'common', refine: 0 } }]
  });
  const emptyRes = await env.runCode(buildDepositAndBuyCode({
    depositExistingInBag: true,
    filterMode: 'stats',
    allowedStoneIds: [],
    candidates: [{ id: 'split', name: 'Split', thai: 'แตกกระจาย', perStone: [] }]
  }));
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.action, 'empty_stat_filter');
  assert.equal(env.events.sent.length, 0);

  // Also fail-closed when allowedStoneIds is omitted (null/undefined) in stats mode
  const omittedAllowRes = await env.runCode(buildDepositAndBuyCode({
    depositExistingInBag: true,
    filterMode: 'stats',
    candidates: [{ id: 'split', name: 'Split', thai: 'แตกกระจาย', perStone: [] }]
  }));
  assert.equal(omittedAllowRes.ok, true);
  assert.equal(omittedAllowRes.action, 'empty_stat_filter');
  assert.equal(env.events.sent.length, 0);

  const busyEnv = createFakeGameEnv({ collection: col, busyFlags: { __isCardBookBusy: true } });
  const busyRes = await busyEnv.runCode(buildDepositAndBuyCode({ candidates: [] }));
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.busy, true);
  assert.equal(busyRes.reason, '__isCardBookBusy');
});

test('VM buildDepositAndBuyCode buys non-variant rare under cap, diffs bag slots, and registers newly bought slot only', async () => {
  const col = { registered: [], cards: [], sets: [], stoneAlbum: makeSampleAlbum() };
  const env = createFakeGameEnv({
    collection: col,
    zeny: 1000000,
    // Player already owns a refined +3 split stone in slot 2 — MUST NOT register slot 2!
    bagItems: [
      { slot: 2, itemId: 96101, qty: 1, locked: false, stone: { id: 'split', tier: 'common', refine: 3, variant: false } }
    ],
    searchListingsByStoneId: {
      split: [
        // Variant is cheaper -> MUST reject
        { listingId: 501, price: 20000, item: { itemId: 96101, stone: { id: 'split', tier: 'common', refine: 0, variant: true } } },
        // Cheap rare under maxPrice -> MUST buy and register newly arrived slot 9!
        { listingId: 502, price: 80000, item: { itemId: 96102, stone: { id: 'split', tier: 'rare', refine: 0, variant: false } } }
      ]
    },
    onCollect({ getBag, setBag }) {
      const next = getBag().slice();
      next.push({ slot: 9, itemId: 96102, qty: 1, locked: false, stone: { id: 'split', tier: 'rare', refine: 0, variant: false } });
      setBag(next);
    }
  });

  const res = await env.runCode(buildDepositAndBuyCode({
    depositExistingInBag: true,
    bagMaxTier: 'common',
    filterMode: 'all',
    candidates: [{ id: 'split', name: 'Split', thai: 'แตกกระจาย', familyId: 'projectile', familyThai: 'ชุดสกิลยิง', perStone: [{ stat: 'MELEE_ATTACK', value: 2 }] }],
    maxPriceZeny: 500000,
    reserveZeny: 200000
  }));

  assert.equal(res.ok, true);
  assert.equal(res.action, 'bought_and_deposited');
  assert.equal(res.listingId, 502);
  assert.equal(res.price, 80000);
  assert.equal(res.deposited, true);

  const searchMsg = env.events.sent.find(e => e.type === 'market' && e.payload.op === 'search');
  assert.equal(searchMsg.payload.filters.category, 'stone');
  assert.deepEqual(searchMsg.payload.filters.stoneIds, ['split']);
  assert.equal(searchMsg.payload.filters.maxPrice, 500000);
  assert.equal(searchMsg.payload.filters.sort, 'price_asc');

  const buyMsg = env.events.sent.find(e => e.type === 'market' && e.payload.op === 'buy');
  assert.equal(buyMsg.payload.listingId, 502);
  const regMsg = env.events.sent.find(e => e.type === 'collection_register');
  assert.equal(regMsg.payload.slot, 9); // NOT slot 2!
  assert.equal(env.events.sent.some(e => e.type === 'collection_register' && e.payload.binder), false);
});

test('Service sibling-account guard prevents duplicate buys and propagates registered stones', async () => {
  const { file, dir } = makeTempConfigFile();
  try {
    const profiles = [
      { id: 'p1', name: 'Main', account: 'acc_shared', debugPort: 49001 },
      { id: 'p2', name: 'Alt', account: 'acc_shared', debugPort: 49002 }
    ];
    let evalCalls = 0;
    let releaseFirst;
    const firstGate = new Promise(r => { releaseFirst = r; });

    const service = createStoneBookService({
      loadProfiles: () => profiles,
      configFile: file,
      queryProfileState: async (p) => ({ online: true, zeny: 2000000, charName: p.name, map: 'Prontera' }),
      evalProfilePort: async (port, code) => {
        evalCalls++;
        if (code.includes('busy-skip-open')) {
          return { result: { ok: true, charName: port === 49001 ? 'Main' : 'Alt', zeny: 2000000, inGame: true, stoneAlbum: makeSampleAlbum(), bagItems: [] } };
        }
        await firstGate;
        return {
          result: {
            ok: true,
            action: 'bought_and_deposited',
            stoneId: 'split',
            name: 'Split',
            thai: 'แตกกระจาย',
            familyId: 'projectile',
            familyThai: 'ชุดสกิลยิง',
            perStone: [{ stat: 'MELEE_ATTACK', value: 2 }],
            price: 50000,
            deposited: true,
            zeny: 1950000,
            charName: 'Main',
            stoneAlbum: makeSampleAlbum()
          }
        };
      }
    });

    await service.scanProfile(profiles[0]);
    await service.scanProfile(profiles[1]);
    const callsBeforeRun = evalCalls;

    const p1Promise = service.runOneCycleForProfile(profiles[0], { manual: true });
    await new Promise(r => setTimeout(r, 15));
    const p2Res = await service.runOneCycleForProfile(profiles[1], { manual: true });
    assert.equal(p2Res.ok, false);
    assert.equal(p2Res.busy, true);
    assert.equal(evalCalls, callsBeforeRun + 1);

    releaseFirst();
    const p1Res = await p1Promise;
    assert.equal(p1Res.ok, true);

    const state = await service.buildState();
    const altRow = state.clients.find(c => c.profileId === 'p2');
    assert.equal(altRow.registeredCount, 4); // split propagated from Main -> Alt!
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REST routes handle settings, bulk/single toggle, fail-closed run-once, scan-now, and state shape', async () => {
  const { file, dir } = makeTempConfigFile();
  try {
    const profiles = [
      { id: 'p1', name: 'Knight', account: 'a1', debugPort: 49101 },
      { id: 'p2', name: 'Wizard', account: 'a2', debugPort: 0 }
    ];
    let evalCount = 0;
    const service = createStoneBookService({
      loadProfiles: () => profiles,
      configFile: file,
      queryProfileState: async (p) => p.debugPort ? { online: true, zeny: 1200000, charName: p.name, map: 'Prontera' } : null,
      evalProfilePort: async () => {
        evalCount++;
        return {
          result: {
            ok: true,
            charName: 'Knight',
            zeny: 1200000,
            inGame: true,
            stoneAlbum: makeSampleAlbum(),
            bagItems: []
          }
        };
      }
    });

    // GET before scan still returns all canonical statGroups
    const g0 = await callRoute(service, 'GET', '/api/stone-book');
    assert.equal(g0.handled, true);
    assert.equal(g0.status, 200);
    assert.equal(g0.json.success, true);
    assert.equal(g0.json.statGroups.length, BOOK_STAT_GROUPS.length);
    assert.equal(g0.json.clients.length, 2);

    // Non-matching route ignored
    assert.equal(await service.handleRoute(makeReq('GET'), {}, '/api/other', () => {}), false);

    // Update global settings to stats mode with EMPTY selectedStats -> run-once must fail-closed
    const sRes = await callRoute(service, 'POST', '/api/stone-book/settings', {
      maxPriceMillion: 0.25,
      bagMaxTier: 'rare',
      filterMode: 'stats',
      selectedStats: []
    });
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json.settings.maxPriceZeny, 250000);
    assert.equal(sRes.json.settings.bagMaxTier, 'rare');

    const failRun = await callRoute(service, 'POST', '/api/stone-book/run-once', { profileId: 'p1' });
    assert.equal(failRun.status, 200);
    assert.equal(failRun.json.result.action, 'empty_stat_filter');
    assert.equal(failRun.json.result.message, EMPTY_STAT_FILTER_MSG);
    assert.equal(evalCount, 0);

    // Scan online profile
    const sc = await callRoute(service, 'POST', '/api/stone-book/scan-now', {});
    assert.equal(sc.status, 200);
    assert.equal(sc.json.scannedCount, 1);
    assert.equal(sc.json.state.discoveredStats.length > 0, true);
    assert.equal(sc.json.state.clients[0].scanned, true);
    assert.equal(sc.json.state.clients[0].familiesSummary.length, 3);
    assert.equal(sc.json.state.clients[0].filteredMissingCount, 0); // empty stats filter

    // Bulk toggle profileIds with per-profile filter override
    const tBulk = await callRoute(service, 'POST', '/api/stone-book/toggle', {
      profileIds: ['p1'],
      enabled: true,
      maxPriceMillion: 0.1,
      filterMode: 'stats',
      selectedStats: ['ATK']
    });
    assert.equal(tBulk.status, 200);
    const p1 = tBulk.json.state.clients.find(c => c.profileId === 'p1');
    assert.equal(p1.enabled, true);
    assert.equal(p1.effectiveMaxPriceMillion, 0.1);
    assert.equal(p1.effectiveMaxPriceZeny, 100000);
    assert.equal(p1.effectiveFilterMode, 'stats');
    assert.deepEqual(p1.effectiveSelectedStats, ['ATK']);
    assert.equal(p1.filteredMissingCount, 2);

    // Clear override back to global (explicit null)
    const tClear = await callRoute(service, 'POST', '/api/stone-book/toggle', {
      profileId: 'p1',
      maxPriceMillion: null,
      filterMode: null,
      selectedStats: null
    });
    assert.equal(tClear.status, 200);
    const p1After = tClear.json.state.clients.find(c => c.profileId === 'p1');
    assert.equal(p1After.effectiveMaxPriceMillion, 0.25);
    assert.equal(p1After.filterMode, null);
    assert.equal(p1After.selectedStats, null);
    assert.equal(p1After.effectiveFilterMode, 'stats');
    assert.deepEqual(p1After.effectiveSelectedStats, []);

    // Re-set override then clear via filterMode: null WITHOUT passing selectedStats
    await callRoute(service, 'POST', '/api/stone-book/toggle', {
      profileId: 'p1',
      filterMode: 'stats',
      selectedStats: ['MATK']
    });
    const tClearImplicit = await callRoute(service, 'POST', '/api/stone-book/toggle', {
      profileId: 'p1',
      filterMode: null
    });
    assert.equal(tClearImplicit.status, 200);
    const p1Implicit = tClearImplicit.json.state.clients.find(c => c.profileId === 'p1');
    assert.equal(p1Implicit.filterMode, null);
    assert.equal(p1Implicit.selectedStats, null);

    // Confirm BUSY_FLAGS contains both card book and stone book
    assert.ok(BUSY_FLAGS.includes('__isCardBookBusy'));
    assert.ok(BUSY_FLAGS.includes('__isStoneBookBusy'));
    assert.ok(BUSY_FLAGS.includes('__planMarketBuyInFlight'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
