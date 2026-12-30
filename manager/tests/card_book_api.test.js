'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');

const {
  createCardBookService,
  BOOK_STAT_GROUPS,
  sanitizeSettings,
  sanitizeProfileEntry,
  formatStatLabel,
  formatBonusText,
  cardMatchesStatFilter,
  resolveEffectiveFilter,
  buildStatGroupsCatalog,
  computeBookStats,
  findBagEligibleCardSlots,
  pickBestCardListing,
  selectCandidateCards,
  buildMissingPreview,
  buildScanProfileCode,
  buildDepositAndBuyCode,
  BUSY_FLAGS
} = require('../card_book_api');

function makeTempConfigFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-book-test-'));
  return { dir, file: path.join(dir, 'card_book_config.json') };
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

function createFakeGameEnv({
  collection,
  bagItems = [],
  zeny = 5000000,
  searchListingsByItemId = {},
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
    lockSnapshots: [],
    keyBDispatched: 0,
    winKeyEvents: [],
    docKeyEvents: [],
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

  const room = {
    sessionId: 'sess_1',
    roomId: 'room_1',
    connection: { isOpen: true },
    state: {
      players: new Map([['sess_1', { name: 'Hero', zeny: currentZeny }]])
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
        isCardBookBusy: Boolean(sandbox.window.__isCardBookBusy),
        planMarketBuyInFlight: Boolean(sandbox.window.__planMarketBuyInFlight),
        sniperPaused: sandbox.window.__sniperPauseDepth > 0
      });

      if (type === 'market' && payload && payload.op === 'search') {
        const iid = Number(payload.filters && payload.filters.itemId);
        const list = searchListingsByItemId[iid] || [];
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
              bag: currentBag,
              pushItem: it => currentBag.push(it)
            });
          }
        }, 10);
      } else if (type === 'collection_register') {
        setTimeout(() => {
          if (typeof onRegister === 'function') {
            onRegister(payload, {
              bag: currentBag,
              collection: activeCollection,
              emit
            });
          } else {
            const slotIdx = currentBag.findIndex(it => it && Number(it.slot) === Number(payload.slot));
            if (slotIdx >= 0) {
              const item = currentBag[slotIdx];
              const iid = Number(item.itemId ?? item.id);
              if (Number(item.qty || 1) > 1) item.qty -= 1;
              else currentBag.splice(slotIdx, 1);
              if (activeCollection && !activeCollection.registered.includes(iid)) {
                activeCollection.registered.push(iid);
              }
              emit('collection', activeCollection);
            }
          }
        }, 10);
      }
    }
  };

  const closeBtn = {
    click() {
      events.winCloseClicked++;
      winOpen = false;
    }
  };

  const makeCollectionWinEl = () => ({
    __reactFiber$abc: {
      memoizedState: {
        queue: {
          getSnapshot: function () { return this.__col || activeCollection; }
        },
        memoizedState: { value: activeCollection },
        next: null
      }
    }
  });
  // Make String(getSnapshot) match /\.collection\b/
  const collectionGetSnap = function () { return activeCollection && activeCollection.collection ? activeCollection.collection : activeCollection; };

  const collectionWinObj = {
    __reactFiber$abc: {
      memoizedState: {
        queue: { getSnapshot: collectionGetSnap },
        memoizedState: { value: activeCollection },
        next: null
      }
    }
  };
  void makeCollectionWinEl;

  const sandbox = {
    console,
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
    RegExp,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    document: {
      activeElement: null,
      dispatchEvent(evt) {
        events.docKeyEvents.push({ key: evt.key, code: evt.code, bubbles: Boolean(evt.bubbles) });
        if (evt && evt.code === 'KeyB') {
          events.keyBDispatched++;
          if (mountCollectionWindowOnKeyB) winOpen = !winOpen;
        }
      },
      querySelector(sel) {
        if (sel === '.hud-name') return { innerText: 'Hero' };
        if (sel === '.collection-window') return winOpen ? collectionWinObj : null;
        if (sel === '.collection-window .win-close') return (winOpen && !hideWinClose) ? closeBtn : null;
        if (sel === '.human-check') return null;
        return null;
      }
    },
    localStorage: {
      getItem(k) {
        if (k === 'webgame.keybinds') return keybindsJson;
        return null;
      }
    },
    window: {
      __gameRoom: room,
      __currentZeny: currentZeny,
      __marketFilterConfig: { autoBuy: true, sniperAlert: true },
      __sniperPauseDepth: 0,
      __latestCharacterData: { name: 'Hero', zeny: currentZeny },
      getGameRoom: () => room,
      getLiveCharacterData: () => ({ name: 'Hero', zeny: currentZeny }),
      getLiveInventoryData: () => ({ items: currentBag }),
      __getClientLiveState: () => ({ map: 'โซลเฮเวน' }),
      pauseSniper() {
        events.pauseCount++;
        sandbox.window.__sniperPauseDepth++;
        sandbox.window.__marketFilterConfig.autoBuy = false;
        sandbox.window.__marketFilterConfig.sniperAlert = false;
      },
      resumeSniper() {
        events.resumeCount++;
        sandbox.window.__sniperPauseDepth = Math.max(0, sandbox.window.__sniperPauseDepth - 1);
        if (sandbox.window.__sniperPauseDepth === 0) {
          sandbox.window.__marketFilterConfig.autoBuy = true;
          sandbox.window.__marketFilterConfig.sniperAlert = true;
        }
      },
      dispatchEvent(evt) {
        events.winKeyEvents.push({ key: evt.key, code: evt.code, bubbles: Boolean(evt.bubbles) });
        if (evt && (evt.code === 'KeyB' || (keybindsJson && evt.code === JSON.parse(keybindsJson)['panel.collection']))) {
          events.keyBDispatched++;
          if (mountCollectionWindowOnKeyB) winOpen = !winOpen;
        }
        if (evt && evt.code === 'Escape' && winOpen) {
          winOpen = false;
        }
      },
      ...busyFlags
    }
  };

  async function runEval(code) {
    return vm.runInNewContext(code, sandbox, { timeout: 15000 });
  }

  return { sandbox, events, runEval, room, getBag: () => currentBag, getZeny: () => currentZeny, getCol: () => activeCollection };
}

test('sanitizeSettings clamps bounds and derives maxPriceZeny', () => {
  const s1 = sanitizeSettings({ maxPriceMillion: 9999, reserveZeny: -50, buyCooldownSec: 1, includeNightAlbum: false });
  assert.equal(s1.maxPriceMillion, 500);
  assert.equal(s1.maxPriceZeny, 500000000);
  assert.equal(s1.reserveZeny, 0);
  assert.equal(s1.buyCooldownSec, 5);
  assert.equal(s1.includeNightAlbum, false);
  assert.equal(s1.depositExistingInBag, true);

  const s2 = sanitizeSettings({ maxPriceMillion: 0.001, buyCooldownSec: 9999 });
  assert.equal(s2.maxPriceMillion, 0.01);
  assert.equal(s2.maxPriceZeny, 10000);
  assert.equal(s2.buyCooldownSec, 3600);
});

test('computeBookStats handles night album toggle and sums card + completed set bonuses', () => {
  const col = {
    registered: [94001, 94002, 94101],
    cards: [
      { itemId: 94001, name: 'Slime Card', bonus: [{ stat: 'LUK', value: 1 }] },
      { itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }, { stat: 'LUK', value: 2 }] },
      { itemId: 94003, name: 'Fabre Card', bonus: [{ stat: 'VIT', value: 2 }] },
      { itemId: 94101, name: 'Night Bat Card', album: 'night', bonus: [{ stat: 'ATK', value: 5 }] },
      { itemId: 94102, name: 'Night Wolf Card', album: 'night', bonus: [{ stat: 'AGI', value: 3 }] }
    ],
    sets: [
      { id: 's1', name: 'Starter', cards: [94001, 94002], bonus: [{ stat: 'ATK', value: 10 }, { stat: 'HP', value: 50 }], complete: true },
      { id: 's2', name: 'Incomplete', cards: [94001, 94003], bonus: [{ stat: 'DEF', value: 99 }], complete: false }
    ]
  };

  const withNight = computeBookStats(col, true);
  assert.equal(withNight.totalCards, 5);
  assert.equal(withNight.registeredCount, 3);
  assert.equal(withNight.missingCount, 2);
  assert.deepEqual(withNight.missingCards.map(c => c.itemId), [94003, 94102]);
  assert.deepEqual(withNight.earnedStats, [
    { stat: 'ATK', value: 15 },
    { stat: 'HP', value: 150 },
    { stat: 'LUK', value: 3 }
  ]);
  assert.equal(formatBonusText(withNight.earnedStats), 'ATK +15, HP +150, LUK +3');

  const noNight = computeBookStats(col, false);
  assert.equal(noNight.totalCards, 3);
  assert.equal(noNight.registeredCount, 2);
  assert.equal(noNight.missingCount, 1);
  assert.deepEqual(noNight.missingCards.map(c => c.itemId), [94003]);
  // Earned account stats stay intact regardless of night buying toggle
  assert.deepEqual(noNight.earnedStats, withNight.earnedStats);
});

test('findBagEligibleCardSlots skips starred & locked and prefers unbound over bound', () => {
  const missing = [
    { itemId: 94001, name: 'Slime Card' },
    { itemId: 94002, name: 'Poring Card' },
    { itemId: 94003, name: 'Fabre Card' }
  ];
  const bag = [
    { slot: 1, itemId: 94001, qty: 1, stars: 1, locked: false, bound: false }, // starred -> skip
    { slot: 2, itemId: 94002, qty: 1, stars: 0, locked: true, bound: false },  // locked -> skip
    { slot: 3, itemId: 94003, qty: 1, stars: 0, locked: false, bound: true },  // bound ok
    { slot: 4, itemId: 94003, qty: 1, stars: 0, locked: false, bound: false }  // unbound preferred!
  ];
  const res = findBagEligibleCardSlots(bag, missing);
  assert.equal(res.length, 1);
  assert.equal(res[0].itemId, 94003);
  assert.equal(res[0].slot, 4);
  assert.equal(res[0].bound, false);
});

test('pickBestCardListing enforces stars=0, !mine, instant-buy, maxPriceZeny, spendable, and qty=1 preference', () => {
  const now = 1000000;
  const listings = [
    { listingId: 1, item: { itemId: 94001, stars: 0 }, qty: 1, price: 100000, mine: true }, // mine
    { listingId: 2, item: { itemId: 94001, stars: 1 }, qty: 1, price: 120000, mine: false }, // starred
    { listingId: 3, item: { itemId: 94001, stars: 0 }, qty: 1, price: 130000, mine: false, auctionEndsAt: now + 5000 }, // active auction
    { listingId: 4, item: { itemId: 94001, stars: 0 }, qty: 1, price: 1500000, mine: false }, // over maxPriceZeny
    { listingId: 5, item: { itemId: 94002, stars: 0 }, qty: 1, price: 50000, mine: false }, // wrong itemId
    { listingId: 6, item: { itemId: 94001, stars: 0 }, qty: 3, price: 450000, mine: false }, // stack cheaper total than #7
    { listingId: 7, item: { itemId: 94001, stars: 0 }, qty: 1, price: 500000, mine: false }, // qty=1 preferred!
    { listingId: 8, item: { itemId: 94001, stars: 0 }, qty: 1, price: 490000, mine: false }  // cheapest qty=1!
  ];

  const picked = pickBestCardListing(listings, 94001, 1000000, 800000, now);
  assert.equal(picked.listingId, 8);

  // If spendable is below #8 (490k), should fall back to #6 (450k stack) since total <= spendable and <= maxPrice
  const pickedStack = pickBestCardListing(listings, 94001, 1000000, 460000, now);
  assert.equal(pickedStack.listingId, 6);

  // If spendable is too low for all eligible listings, return null
  assert.equal(pickBestCardListing(listings, 94001, 1000000, 100000, now), null);
});

test('selectCandidateCards sorts cheapest-first, skips bag cards and miss cooldowns', () => {
  const now = 100000;
  const missing = [
    { itemId: 1, name: 'Expensive' },
    { itemId: 2, name: 'CheapLive' },
    { itemId: 3, name: 'MidAvg' },
    { itemId: 4, name: 'InBag' },
    { itemId: 5, name: 'OnCooldown' },
    { itemId: 6, name: 'Unknown' },
    { itemId: 7, name: 'CheaperLive' }
  ];
  const priceMap = {
    1: { lowestPrice: 5000000, avgPrice: 4000000 },
    2: { lowestPrice: 400000, avgPrice: 450000 },
    3: { lowestPrice: 0, avgPrice: 700000 },
    5: { lowestPrice: 100000 },
    7: { lowestPrice: 200000 }
  };
  const cooldowns = { 5: now + 60000 };
  const bagSet = new Set([4]);

  const picked = selectCandidateCards(missing, priceMap, 1000000, cooldowns, now, 6, bagSet);
  assert.deepEqual(picked.map(c => c.itemId), [7, 2, 3, 6, 1]);

  const preview = buildMissingPreview(missing, priceMap, 1000000, bagSet, 10);
  assert.equal(preview.missingInBagCount, 1);
  assert.equal(preview.missingUnderLimitCount, 3); // items 2, 5, 7 have lowestPrice <= 1M
  assert.equal(preview.missingPreview[0].itemId, 4); // inBag first
  assert.equal(preview.missingPreview[1].itemId, 5); // lowest price under limit
});

test('in-page buildScanProfileCode opens CollectionWindow via KeyB, reads Fiber, closes it', async () => {
  const col = {
    registered: [94001],
    cards: [
      { itemId: 94001, name: 'Slime Card', bonus: [{ stat: 'LUK', value: 1 }] },
      { itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }
    ],
    sets: []
  };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 7, itemId: 94002, name: 'Poring Card', qty: 1, stars: 0, locked: false, bound: false }]
  });
  const res = await env.runEval(buildScanProfileCode());
  assert.equal(res.ok, true);
  assert.equal(env.events.keyBDispatched, 1);
  assert.equal(env.events.winCloseClicked, 1);
  assert.deepEqual(res.collection.registered, [94001]);
  assert.equal(res.bagItems.length, 1);
  assert.equal(res.bagItems[0].slot, 7);
});

test('in-page buildDepositAndBuyCode deposits bag card first without searching market and releases locks', async () => {
  const col = {
    registered: [],
    cards: [{ itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }],
    sets: []
  };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 5, itemId: 94002, name: 'Poring Card', qty: 1, stars: 0, locked: false }]
  });
  const res = await env.runEval(buildDepositAndBuyCode({
    depositExistingInBag: true,
    includeNightAlbum: true,
    candidates: [{ itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }],
    maxPriceZeny: 1000000,
    reserveZeny: 200000
  }));

  assert.equal(res.ok, true);
  assert.equal(res.action, 'deposited_from_bag');
  assert.equal(res.deposited, true);
  // Must NOT send any market search/buy when deposited from bag!
  assert.equal(env.events.sent.some(e => e.type === 'market'), false);
  const regMsg = env.events.sent.find(e => e.type === 'collection_register');
  assert.ok(regMsg);
  assert.equal(regMsg.payload.slot, 5);
  assert.equal(regMsg.isCardBookBusy, true);
  assert.equal(regMsg.planMarketBuyInFlight, true);
  assert.equal(regMsg.sniperPaused, true);
  // Locks released afterwards
  assert.equal(env.sandbox.window.__isCardBookBusy, false);
  assert.equal(env.sandbox.window.__planMarketBuyInFlight, false);
  assert.equal(env.events.pauseCount, 1);
  assert.equal(env.events.resumeCount, 1);
});

test('in-page buildDepositAndBuyCode executes search -> buy(pay:zeny) -> collect_all -> collection_register in one lock window', async () => {
  const serverNow = Date.now();
  const col = {
    registered: [94001],
    cards: [
      { itemId: 94001, name: 'Slime Card', bonus: [{ stat: 'LUK', value: 1 }] },
      { itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }
    ],
    sets: []
  };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [],
    zeny: 1200000,
    serverNow,
    searchListingsByItemId: {
      94002: [
        { listingId: 10, item: { itemId: 94002, stars: 1 }, qty: 1, price: 100000, mine: false }, // starred trap!
        { listingId: 11, item: { itemId: 94002, stars: 0 }, qty: 1, price: 200000, mine: false, auctionEndsAt: serverNow + 60000 }, // auction trap!
        { listingId: 12, item: { itemId: 94002, stars: 0 }, qty: 1, price: 650000, mine: false } // valid!
      ]
    },
    onCollect: ({ pushItem }) => {
      pushItem({ slot: 9, itemId: 94002, name: 'Poring Card', qty: 1, stars: 0, locked: false, bound: false });
    }
  });

  const res = await env.runEval(buildDepositAndBuyCode({
    depositExistingInBag: true,
    includeNightAlbum: true,
    candidates: [{ itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }],
    maxPriceZeny: 1000000,
    reserveZeny: 200000
  }));

  assert.equal(res.ok, true);
  assert.equal(res.action, 'bought_and_deposited');
  assert.equal(res.listingId, 12);
  assert.equal(res.price, 650000);
  assert.equal(res.deposited, true);

  const searchMsg = env.events.sent.find(e => e.type === 'market' && e.payload.op === 'search');
  assert.deepEqual(searchMsg.payload.filters, {
    itemId: 94002,
    category: 'card',
    maxPrice: 1000000,
    sort: 'price_asc',
    page: 0
  });

  const buyMsg = env.events.sent.find(e => e.type === 'market' && e.payload.op === 'buy');
  assert.deepEqual(buyMsg.payload, { op: 'buy', listingId: 12, price: 650000, pay: 'zeny' });
  assert.equal(buyMsg.isCardBookBusy, true);
  assert.equal(buyMsg.planMarketBuyInFlight, true);
  assert.equal(buyMsg.sniperPaused, true);

  const collectMsg = env.events.sent.find(e => e.type === 'market' && e.payload.op === 'collect_all');
  assert.ok(collectMsg);
  const regMsg = env.events.sent.find(e => e.type === 'collection_register');
  assert.deepEqual(regMsg.payload, { slot: 9 });
  assert.equal(regMsg.isCardBookBusy, true);
  assert.equal(regMsg.planMarketBuyInFlight, true);

  assert.equal(env.sandbox.window.__isCardBookBusy, false);
  assert.equal(env.sandbox.window.__planMarketBuyInFlight, false);
  assert.equal(env.getZeny(), 550000);
  assert.equal(env.getBag().length, 0);
  assert.deepEqual(env.getCol().registered, [94001, 94002]);
});

test('in-page buildDepositAndBuyCode skips immediately when another busy flag is active', async () => {
  const env = createFakeGameEnv({
    collection: { registered: [], cards: [], sets: [] },
    busyFlags: { __isAutoSellingNow: true }
  });
  const res = await env.runEval(buildDepositAndBuyCode({
    candidates: [{ itemId: 94002, name: 'Poring Card' }]
  }));
  assert.equal(res.ok, false);
  assert.equal(res.busy, true);
  assert.equal(res.reason, '__isAutoSellingNow');
  assert.equal(env.events.sent.length, 0);
});

test('REST API endpoints cover GET, settings, toggle, scan-now, run-once, and tick isBusy gate', async () => {
  const { dir, file } = makeTempConfigFile();
  let now = 1000000;
  let globalBusy = false;

  const profiles = [
    { id: 'p1', name: 'Acc1', account: 'a1', debugPort: 49991, lastCharName: 'Knight1' },
    { id: 'p2', name: 'Acc2', account: 'a2', debugPort: 0, lastCharName: 'Mage2' }
  ];

  const col = {
    registered: [94001],
    cards: [
      { itemId: 94001, name: 'Slime Card', bonus: [{ stat: 'LUK', value: 1 }] },
      { itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }
    ],
    sets: []
  };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [],
    zeny: 2500000,
    searchListingsByItemId: {
      94002: [{ listingId: 55, item: { itemId: 94002, stars: 0 }, qty: 1, price: 450000, mine: false }]
    },
    onCollect: ({ pushItem }) => {
      pushItem({ slot: 3, itemId: 94002, name: 'Poring Card', qty: 1, stars: 0, locked: false });
    }
  });

  const service = createCardBookService({
    loadProfiles: () => profiles,
    evalProfilePort: async (port, code) => {
      if (port === 49991) return { success: true, result: await env.runEval(code) };
      return { success: false, error: 'offline' };
    },
    getCardPriceMap: () => ({ 94002: { lowestPrice: 450000, avgPrice: 500000 } }),
    getGameItems: async () => ({ cards: [{ id: 94001 }, { id: 94002 }] }),
    isBusy: () => globalBusy,
    configFile: file,
    clock: () => now
  });

  try {
    // 1. GET /api/card-book
    const g1 = await callRoute(service, 'GET', '/api/card-book');
    assert.equal(g1.handled, true);
    assert.equal(g1.json.success, true);
    assert.equal(g1.json.settings.maxPriceMillion, 1);
    assert.equal(g1.json.profiles.length, 2);
    assert.equal(g1.json.profiles[0].enabled, false);

    // 2. POST /api/card-book/settings
    const s1 = await callRoute(service, 'POST', '/api/card-book/settings', {
      maxPriceMillion: 2.5,
      reserveZeny: 300000,
      buyCooldownSec: 15,
      includeNightAlbum: false
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.json.settings.maxPriceMillion, 2.5);
    assert.equal(s1.json.settings.maxPriceZeny, 2500000);
    assert.equal(s1.json.settings.reserveZeny, 300000);
    assert.equal(s1.json.settings.includeNightAlbum, false);

    // 3. POST /api/card-book/toggle (onlyOnline + per-profile maxPriceMillion override without flipping enabled)
    const t1 = await callRoute(service, 'POST', '/api/card-book/toggle', { profileId: '*', enabled: true, onlyOnline: true });
    assert.equal(t1.status, 200);
    assert.equal(t1.json.state.profiles.find(p => p.profileId === 'p1').enabled, true);
    assert.equal(t1.json.state.profiles.find(p => p.profileId === 'p2').enabled, false);

    const t2 = await callRoute(service, 'POST', '/api/card-book/toggle', { profileId: 'p1', maxPriceMillion: 0.8 });
    assert.equal(t2.status, 200);
    const p1After = t2.json.state.profiles.find(p => p.profileId === 'p1');
    assert.equal(p1After.enabled, true); // unchanged!
    assert.equal(p1After.maxPriceMillion, 0.8);
    assert.equal(p1After.effectiveMaxPriceZeny, 800000);

    // 4. POST /api/card-book/scan-now
    const sc = await callRoute(service, 'POST', '/api/card-book/scan-now', { profileId: 'p1' });
    assert.equal(sc.status, 200);
    assert.equal(sc.json.scannedCount, 1);
    const p1Scan = sc.json.state.profiles.find(p => p.profileId === 'p1');
    assert.equal(p1Scan.registeredCount, 1);
    assert.equal(p1Scan.missingCount, 1);
    assert.equal(p1Scan.missingUnderLimitCount, 1);

    // 5. tick() respects global isBusy()
    globalBusy = true;
    await service.tick();
    assert.equal(env.events.sent.length, 0);
    globalBusy = false;

    // 6. POST /api/card-book/run-once
    const run = await callRoute(service, 'POST', '/api/card-book/run-once', { profileId: 'p1' });
    assert.equal(run.status, 200);
    assert.equal(run.json.result.action, 'bought_and_deposited');
    assert.equal(run.json.state.summary.totalBought, 1);
    assert.equal(run.json.state.summary.totalDeposited, 1);
    assert.equal(run.json.state.summary.totalSpent, 450000);
    assert.equal(run.json.state.history.length, 1);
    assert.equal(run.json.state.history[0].cardId, 94002);
    assert.equal(run.json.state.profiles.find(p => p.profileId === 'p1').registeredCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fix #1: queryProfileState controls real online/inGame/zeny/isJailed, onlyOnline, and bulk scan skips dead ports', async () => {
  const { dir, file } = makeTempConfigFile();
  const profiles = [
    { id: 'p_on', name: 'Online', account: 'acc1', debugPort: 49901, lastCharName: 'Knight' },
    { id: 'p_off_port', name: 'OfflineWithPort', account: 'acc2', debugPort: 49902, lastCharName: 'Ghost' },
    { id: 'p_jail', name: 'Jailed', account: 'acc3', debugPort: 49903, lastCharName: 'Convict' }
  ];
  const evalCalls = [];
  const service = createCardBookService({
    loadProfiles: () => profiles,
    evalProfilePort: async (port) => {
      evalCalls.push(port);
      if (port === 49901) {
        return {
          success: true,
          result: {
            ok: true,
            charName: 'Knight',
            zeny: 3456000,
            inGame: true,
            busy: [],
            collection: { registered: [], cards: [{ itemId: 94001, name: 'Slime Card', bonus: [] }], sets: [] },
            bagItems: []
          }
        };
      }
      return { success: false, error: 'connect ECONNREFUSED 127.0.0.1:' + port };
    },
    queryProfileState: async (p) => {
      if (p.id === 'p_on') return { online: true, charName: 'Knight', zeny: 3456000, map: 'โซลเฮเวน', screenPhase: 'in_game' };
      if (p.id === 'p_jail') return { online: true, charName: 'Convict', zeny: 999000, map: 'คุกหลวง', screenPhase: 'in_game' };
      return { error: 'ECONNREFUSED' };
    },
    getCardPriceMap: () => ({}),
    getGameItems: async () => ({ cards: [{ id: 94001 }] }),
    isBusy: () => false,
    configFile: file
  });
  try {
    const g = await callRoute(service, 'GET', '/api/card-book');
    const rowOn = g.json.profiles.find(p => p.profileId === 'p_on');
    const rowOff = g.json.profiles.find(p => p.profileId === 'p_off_port');
    assert.equal(rowOn.online, true);
    assert.equal(rowOn.zeny, 3456000);
    assert.equal(rowOff.online, false);
    assert.equal(rowOff.zeny, 0);

    // onlyOnline toggle must NOT enable p_off_port even though it has a static debugPort
    await callRoute(service, 'POST', '/api/card-book/toggle', { profileId: '*', enabled: true, onlyOnline: true });
    const g2 = await callRoute(service, 'GET', '/api/card-book');
    assert.equal(g2.json.profiles.find(p => p.profileId === 'p_on').enabled, true);
    assert.equal(g2.json.profiles.find(p => p.profileId === 'p_off_port').enabled, false);

    // bulk scan-now skips offline dead port 49902 and doesn't persist ECONNREFUSED
    await callRoute(service, 'POST', '/api/card-book/scan-now', {});
    assert.equal(evalCalls.includes(49902), false);
    const g3 = await callRoute(service, 'GET', '/api/card-book');
    assert.equal(g3.json.profiles.find(p => p.profileId === 'p_off_port').lastError, '');

    // jailed profile blocked in run-once with top-level error
    const runJail = await callRoute(service, 'POST', '/api/card-book/run-once', { profileId: 'p_jail' });
    assert.equal(runJail.status, 400);
    assert.equal(runJail.json.success, false);
    assert.equal(runJail.json.error, 'ตัวละครอยู่ในคุก');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fix #2 & #3: single window keydown (bubbles:false), custom keybind, Escape fallback, and no collection listener leak', async () => {
  const col = {
    registered: [],
    cards: [{ itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }],
    sets: []
  };
  const env = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 5, itemId: 94002, name: 'Poring Card', qty: 1, stars: 0, locked: false }],
    keybindsJson: JSON.stringify({ 'panel.collection': 'KeyN' }),
    hideWinClose: true
  });

  const scanRes = await env.runEval(buildScanProfileCode());
  assert.equal(scanRes.ok, true);
  assert.equal(env.events.docKeyEvents.length, 0);
  assert.equal(env.events.winKeyEvents.length, 2); // open KeyN + close Escape
  assert.deepEqual(env.events.winKeyEvents[0], { key: 'n', code: 'KeyN', bubbles: false });
  assert.deepEqual(env.events.winKeyEvents[1], { key: 'Escape', code: 'Escape', bubbles: false });

  // Deposit confirms early via collection message; temp listener MUST be unsubscribed in finally
  const depRes = await env.runEval(buildDepositAndBuyCode({
    depositExistingInBag: true,
    includeNightAlbum: true,
    candidates: [],
    maxPriceZeny: 1000000,
    reserveZeny: 0
  }));
  assert.equal(depRes.ok, true);
  assert.equal(depRes.action, 'deposited_from_bag');
  // 1 persistent room hook + 1 temp listener from waitRegisterConfirm (which MUST be unsub'd)
  assert.equal(env.events.collectionSubCount, 2);
  assert.equal(env.events.collectionUnsubCount, 1);
});

test('fix #4 & #5: same-account guard, pending card propagation, no double-count in missingPreview, and lateHit qty guard', async () => {
  // 5a: buildMissingPreview must NOT double-count cards that are both inBag and underLimit
  const preview = buildMissingPreview(
    [
      { itemId: 1, name: 'InBagAndCheap' },
      { itemId: 2, name: 'OnlyCheap' },
      { itemId: 3, name: 'TooExpensive' }
    ],
    { 1: { lowestPrice: 200000 }, 2: { lowestPrice: 300000 }, 3: { lowestPrice: 5000000 } },
    1000000,
    new Set([1]),
    10
  );
  assert.equal(preview.missingInBagCount, 1);
  assert.equal(preview.missingUnderLimitCount, 1);

  // 5b: lateHit must NOT steal a pre-existing bag card when depositExistingInBag is false and buy fails
  const envLate = createFakeGameEnv({
    collection: { registered: [], cards: [{ itemId: 94002, name: 'Poring Card', bonus: [] }], sets: [] },
    bagItems: [{ slot: 2, itemId: 94002, name: 'Poring Card', qty: 1, stars: 0, locked: false }],
    zeny: 2000000,
    searchListingsByItemId: {
      94002: [{ listingId: 77, item: { itemId: 94002, stars: 0 }, qty: 1, price: 300000, mine: false }]
    },
    onBuy: () => { /* simulate buy failing silently: zeny unchanged, bag unchanged */ }
  });
  const lateRes = await envLate.runEval(buildDepositAndBuyCode({
    depositExistingInBag: false,
    includeNightAlbum: true,
    candidates: [{ itemId: 94002, name: 'Poring Card', bonus: [] }],
    maxPriceZeny: 1000000,
    reserveZeny: 0
  }));
  assert.equal(lateRes.ok, true);
  assert.equal(lateRes.action, 'no_matching_listing');
  assert.equal(envLate.events.sent.some(e => e.type === 'collection_register'), false);

  // 4: same-account concurrent run-once blocked + bought_pending_deposit blocks sibling + bag deposit syncs registered
  const { dir, file } = makeTempConfigFile();
  const profiles = [
    { id: 's1', name: 'CharA', account: 'SharedAcc', debugPort: 49911 },
    { id: 's2', name: 'CharB', account: 'sharedacc', debugPort: 49912 }
  ];
  let releaseS1;
  const s1Gate = new Promise(res => { releaseS1 = res; });
  let s2SawSkipIds = null;
  const sharedCol = { registered: [], cards: [{ itemId: 94002, name: 'Poring Card', bonus: [{ stat: 'HP', value: 100 }] }], sets: [] };

  const service = createCardBookService({
    loadProfiles: () => profiles,
    evalProfilePort: async (port, code) => {
      if (port === 49911 && code.includes('__isCardBookBusy = true')) {
        await s1Gate;
        return {
          success: true,
          result: {
            ok: true,
            action: 'bought_pending_deposit',
            itemId: 94002,
            name: 'Poring Card',
            bonus: [{ stat: 'HP', value: 100 }],
            price: 400000,
            deposited: false,
            missIds: [],
            zeny: 1000000,
            collection: sharedCol
          }
        };
      }
      if (port === 49912 && code.includes('__isCardBookBusy = true')) {
        s2SawSkipIds = code.includes('94002');
        return { success: true, result: { ok: true, action: 'no_candidates', missIds: [], zeny: 1000000, collection: sharedCol } };
      }
      return { success: true, result: { ok: true, charName: port === 49911 ? 'CharA' : 'CharB', zeny: 1400000, inGame: true, busy: [], collection: sharedCol, bagItems: [] } };
    },
    getCardPriceMap: () => ({ 94002: { lowestPrice: 400000 } }),
    getGameItems: async () => ({ cards: [{ id: 94002 }] }),
    isBusy: () => false,
    configFile: file
  });
  try {
    await callRoute(service, 'POST', '/api/card-book/scan-now', {});
    const p1Promise = callRoute(service, 'POST', '/api/card-book/run-once', { profileId: 's1' });
    // Wait a tick for s1 to enter accountInFlight
    await new Promise(r => setTimeout(r, 20));
    const p2Blocked = await callRoute(service, 'POST', '/api/card-book/run-once', { profileId: 's2' });
    assert.equal(p2Blocked.status, 400);
    assert.equal(p2Blocked.json.success, false);
    assert.match(p2Blocked.json.error, /ไอดีเดียวกัน/);

    releaseS1();
    const p1Done = await p1Promise;
    assert.equal(p1Done.json.success, true);
    assert.match(p1Done.json.result.message, /ซื้อแล้วรอยัดสมุด/);

    // Now s2 runs after s1 bought_pending_deposit -> 94002 must be skipped via skipItemIds!
    const p2After = await callRoute(service, 'POST', '/api/card-book/run-once', { profileId: 's2' });
    assert.equal(p2After.json.success, true);
    assert.equal(s2SawSkipIds, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Feature A: sanitizeSettings, sanitizeProfileEntry, and resolveEffectiveFilter handle filterMode & selectedStats', () => {
  const s = sanitizeSettings({
    filterMode: 'stats',
    selectedStats: [' atk ', 'MATK', 'atk', '', 'cri', ...Array.from({ length: 50 }, (_, i) => `RAW_${i}`)]
  });
  assert.equal(s.filterMode, 'stats');
  assert.equal(s.selectedStats.length, 40);
  assert.deepEqual(s.selectedStats.slice(0, 3), ['ATK', 'MATK', 'CRI']);

  const sDef = sanitizeSettings({ filterMode: 'bogus', selectedStats: 'invalid' });
  assert.equal(sDef.filterMode, 'all');
  assert.deepEqual(sDef.selectedStats, []);

  const pInherit = sanitizeProfileEntry({});
  assert.equal(pInherit.filterMode, null);
  assert.equal(pInherit.selectedStats, null);
  assert.deepEqual(resolveEffectiveFilter(s, pInherit), {
    filterMode: 'stats',
    selectedStats: s.selectedStats
  });

  const pAll = sanitizeProfileEntry({ filterMode: 'all', selectedStats: ['MATK'] });
  assert.deepEqual(resolveEffectiveFilter(s, pAll), { filterMode: 'all', selectedStats: [] });

  const pCustom = sanitizeProfileEntry({ filterMode: 'stats', selectedStats: ['matk', 'hp'] });
  assert.deepEqual(resolveEffectiveFilter(s, pCustom), { filterMode: 'stats', selectedStats: ['MATK', 'HP'] });

  const pEmpty = sanitizeProfileEntry({ filterMode: 'stats', selectedStats: [] });
  assert.deepEqual(resolveEffectiveFilter(s, pEmpty), { filterMode: 'stats', selectedStats: [] });

  const pFallbackStats = sanitizeProfileEntry({ filterMode: 'stats', selectedStats: null });
  assert.deepEqual(resolveEffectiveFilter(s, pFallbackStats), {
    filterMode: 'stats',
    selectedStats: s.selectedStats
  });
});

test('Feature A: BOOK_STAT_GROUPS, formatStatLabel, and cardMatchesStatFilter cover all 35 game keys & ignore equip attributes', () => {
  const expectedIds = ['ATK', 'MATK', 'CRI', 'HP', 'SP', 'DEF', 'MDEF', 'HIT', 'FLEE', 'ASPD', 'STR', 'AGI', 'VIT', 'INT', 'DEX', 'LUK', 'DMG_RED', 'VS_BOSS', 'HEAL'];
  assert.deepEqual(BOOK_STAT_GROUPS.map(g => g.id), expectedIds);
  assert.ok(BUSY_FLAGS.includes('__isStoneBookBusy'));

  // All 35 bonus keys from live game wiki-data (#145)
  const keys35 = [
    'MAXHP', 'MAGIC_ATTACK', 'MELEE_ATTACK', 'MELEE_DEFENSE', 'MAGIC_DEFENSE',
    'FLEE', 'HIT', 'MAXSP', 'INT', 'VIT', 'CRI', 'AGI', 'MAXHP_PERCENT', 'LUK',
    'DEX', 'STR', 'RANGE_DAMAGE_PERCENT', 'MATK_PERCENT', 'VS_BOSS', 'DAMAGE_REDUCTION',
    'MAXSP_PERCENT', 'BLOCK_CHANCE', 'ATK_PERCENT', 'VS_SIZE_ALL', 'RESIST_ELEMENT_WATER',
    'MELEE_DAMAGE_PERCENT', 'MAGIC_DAMAGE_PERCENT', 'RESIST_SIZE_SMALL', 'RESIST_SIZE_MEDIUM',
    'RESIST_SIZE_LARGE', 'ATK_SPEED_PERCENT', 'RESIST_ELEMENT_NEUTRAL', 'POTION_HEAL_PERCENT',
    'HEAL_POWER', 'FREEZE_RESIST'
  ];
  for (const k of keys35) {
    assert.ok(formatStatLabel(k).length > 0);
  }
  assert.equal(formatStatLabel('MELEE_ATTACK'), 'ATK');
  assert.equal(formatStatLabel('MAGIC_ATTACK'), 'MATK');
  assert.equal(formatStatLabel('CRI'), 'CRIT');
  assert.equal(formatStatLabel('MAXHP'), 'Max HP');
  assert.equal(formatStatLabel('RESIST_ELEMENT_FIRE'), 'ลดดาเมจจากธาตุ FIRE %');
  assert.equal(formatStatLabel('VS_RACE_UNDEAD'), 'ดาเมจใส่เผ่า UNDEAD %');

  const atkCard = { itemId: 1, name: 'Hydra', bonus: [{ stat: 'MELEE_ATTACK', value: 3 }] };
  const rangeCard = { itemId: 2, name: 'Thalassa', bonus: [{ stat: 'RANGE_DAMAGE_PERCENT', value: 5 }] };
  const matkCard = { itemId: 3, name: 'Imp', bonus: [{ stat: 'MAGIC_ATTACK', value: 4 }] };
  const criCard = { itemId: 4, name: 'Rabbit', bonus: [{ stat: 'CRI', value: 1 }] };
  const hpCard = { itemId: 5, name: 'Cocoon', bonus: [{ stat: 'MAXHP', value: 30 }] };
  const resistCard = { itemId: 6, name: 'Naga', bonus: [{ stat: 'RESIST_ELEMENT_WATER', value: 5 }] };
  const bossCard = { itemId: 7, name: 'Ignirath', bonus: [{ stat: 'VS_BOSS', value: 4 }] };
  const healCard = { itemId: 8, name: 'Dryad', bonus: [{ stat: 'POTION_HEAL_PERCENT', value: 2 }] };
  const rawOnlyCard = { itemId: 9, name: 'Special', bonus: [{ stat: 'CUSTOM_XYZ', value: 7 }] };
  // Card whose equip `attributes` has ATK, but album/bonus is ONLY DEF!
  const equipTrapCard = { itemId: 10, name: 'Trap', bonus: [{ stat: 'MELEE_DEFENSE', value: 2 }], attributes: [{ type: 'MELEE_ATTACK', value: 50 }] };

  assert.equal(cardMatchesStatFilter(atkCard, 'all', []), true);
  assert.equal(cardMatchesStatFilter(atkCard, 'stats', []), false); // FAIL-CLOSED
  assert.equal(cardMatchesStatFilter(atkCard, 'stats', ['ATK']), true);
  assert.equal(cardMatchesStatFilter(rangeCard, 'stats', ['ATK']), true);
  assert.equal(cardMatchesStatFilter(matkCard, 'stats', ['ATK']), false);
  assert.equal(cardMatchesStatFilter(matkCard, 'stats', ['MATK']), true);
  assert.equal(cardMatchesStatFilter(criCard, 'stats', ['CRI']), true);
  assert.equal(cardMatchesStatFilter(hpCard, 'stats', ['HP']), true);
  assert.equal(cardMatchesStatFilter(resistCard, 'stats', ['DMG_RED']), true);
  assert.equal(cardMatchesStatFilter(bossCard, 'stats', ['VS_BOSS']), true);
  assert.equal(cardMatchesStatFilter(healCard, 'stats', ['HEAL']), true);
  assert.equal(cardMatchesStatFilter(rawOnlyCard, 'stats', ['CUSTOM_XYZ']), true);
  assert.equal(cardMatchesStatFilter(rawOnlyCard, 'stats', ['ATK']), false);
  assert.equal(cardMatchesStatFilter(equipTrapCard, 'stats', ['ATK']), false); // must ignore attributes!
  assert.equal(cardMatchesStatFilter(equipTrapCard, 'stats', ['DEF']), true);

  // `album` fallback from game_items_cache.json works when `bonus` is absent
  const cacheCard = { id: 94001, name: 'Slime Card', album: [{ stat: 'LUK', value: 1 }] };
  assert.equal(cardMatchesStatFilter(cacheCard, 'stats', ['LUK']), true);
  assert.equal(cardMatchesStatFilter(cacheCard, 'stats', ['ATK']), false);

  const catalog = buildStatGroupsCatalog([atkCard, rangeCard, matkCard, rawOnlyCard]);
  assert.equal(catalog.find(g => g.id === 'ATK').count, 2);
  assert.equal(catalog.find(g => g.id === 'MATK').count, 1);
  assert.equal(catalog.find(g => g.id === 'HP').count, 0); // zero-count canonical groups preserved
  assert.equal(catalog.find(g => g.id === 'CUSTOM_XYZ').count, 1);
});

test('Feature A: helpers filter bag deposit, candidates, and preview by active stat filter', () => {
  const missing = [
    { itemId: 101, name: 'ATK Card', bonus: [{ stat: 'MELEE_ATTACK', value: 3 }] },
    { itemId: 102, name: 'MATK Card', bonus: [{ stat: 'MAGIC_ATTACK', value: 4 }] },
    { itemId: 103, name: 'HP Card', bonus: [{ stat: 'MAXHP', value: 30 }] }
  ];
  const bag = [
    { slot: 0, itemId: 101, qty: 1, stars: 0, locked: false },
    { slot: 1, itemId: 102, qty: 1, stars: 0, locked: false }
  ];
  assert.deepEqual(findBagEligibleCardSlots(bag, missing, 'stats', ['MATK']).map(x => x.itemId), [102]);
  assert.deepEqual(findBagEligibleCardSlots(bag, missing, 'stats', []), []);

  const prices = {
    101: { lowestPrice: 100000 },
    102: { lowestPrice: 150000 },
    103: { lowestPrice: 50000 }
  };
  assert.deepEqual(selectCandidateCards(missing, prices, 1000000, {}, Date.now(), 6, new Set(), 'stats', ['MATK', 'HP']).map(c => c.itemId), [103, 102]);
  assert.deepEqual(selectCandidateCards(missing, prices, 1000000, {}, Date.now(), 6, new Set(), 'stats', []), []);

  const prev = buildMissingPreview(missing, prices, 1000000, new Set([101]), 10, 'stats', ['MATK']);
  assert.equal(prev.missingPreview.length, 1);
  assert.equal(prev.missingPreview[0].itemId, 102);
  assert.equal(prev.missingPreview[0].bonusText, 'MATK +4');
  assert.deepEqual(prev.missingPreview[0].matchedGroups, ['MATK']);
  assert.equal(prev.missingInBagCount, 0);
  assert.equal(prev.missingUnderLimitCount, 1);
});

test('Feature A: in-page buildDepositAndBuyCode enforces stat filter, fail-closed empty stats, and __isStoneBookBusy guard', async () => {
  const col = {
    registered: [],
    cards: [
      { itemId: 94001, name: 'DEF Card', bonus: [{ stat: 'MELEE_DEFENSE', value: 2 }] },
      { itemId: 94002, name: 'ATK Card', bonus: [{ stat: 'MELEE_ATTACK', value: 3 }] }
    ],
    sets: []
  };

  // 1. Stone Book busy flag blocks Card Book immediately
  const envBusy = createFakeGameEnv({ collection: col, bagItems: [], zeny: 2000000 });
  envBusy.sandbox.window.__isStoneBookBusy = true;
  const rBusy = await envBusy.runEval(buildDepositAndBuyCode({
    depositExistingInBag: true,
    filterMode: 'all',
    selectedStats: [],
    candidates: [],
    maxPriceZeny: 1000000,
    reserveZeny: 0
  }));
  assert.equal(rBusy.ok, false);
  assert.equal(rBusy.busy, true);
  assert.equal(rBusy.reason, '__isStoneBookBusy');

  // 2. Fail-closed: stats mode with 0 selected stats deposits NOTHING and searches NOTHING
  const envEmpty = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 0, itemId: 94001, name: 'DEF Card', qty: 1, stars: 0, locked: false }],
    zeny: 2000000,
    searchListingsByItemId: { 94002: [{ listingId: 5, item: { itemId: 94002, stars: 0 }, qty: 1, price: 200000, mine: false }] }
  });
  const rEmpty = await envEmpty.runEval(buildDepositAndBuyCode({
    depositExistingInBag: true,
    filterMode: 'stats',
    selectedStats: [],
    candidates: [col.cards[1]],
    maxPriceZeny: 1000000,
    reserveZeny: 0
  }));
  assert.equal(rEmpty.ok, true);
  assert.equal(rEmpty.action, 'no_stats_selected');
  assert.equal(envEmpty.events.sent.length, 0);

  // 3. Bag has non-matching DEF card; filter is ATK -> must NOT deposit DEF card, SHOULD buy & deposit ATK card!
  const envFilter = createFakeGameEnv({
    collection: col,
    bagItems: [{ slot: 0, itemId: 94001, name: 'DEF Card', qty: 1, stars: 0, locked: false }],
    zeny: 2000000,
    searchListingsByItemId: {
      94002: [{ listingId: 9, item: { itemId: 94002, stars: 0 }, qty: 1, price: 250000, mine: false }]
    },
    onCollect: ({ pushItem }) => {
      pushItem({ slot: 9, itemId: 94002, name: 'ATK Card', qty: 1, stars: 0, locked: false, bound: false });
    }
  });
  const rFilter = await envFilter.runEval(buildDepositAndBuyCode({
    depositExistingInBag: true,
    filterMode: 'stats',
    selectedStats: ['ATK'],
    allowedItemIds: [94002],
    candidates: [col.cards[0], col.cards[1]], // even ifDEF leaked into candidates, in-page filter rejects it!
    maxPriceZeny: 1000000,
    reserveZeny: 0
  }));
  assert.equal(rFilter.ok, true);
  assert.equal(rFilter.action, 'bought_and_deposited');
  assert.equal(rFilter.itemId, 94002);
  assert.equal(envFilter.events.sent.some(e => e.type === 'collection_register' && e.payload.slot === 0), false);
});

test('Feature A: REST API exposes statGroups, per-profile filter overrides, clear via null, and fail-closed run-once', async () => {
  const { dir, file } = makeTempConfigFile();
  const profiles = [
    { id: 'h1', name: 'Hunter', debugPort: 49921 },
    { id: 'w1', name: 'Wizard', debugPort: 49922 }
  ];
  const col = {
    registered: [],
    cards: [
      { itemId: 94001, name: 'Hydra Card', bonus: [{ stat: 'MELEE_ATTACK', value: 3 }] },
      { itemId: 94002, name: 'Imp Card', bonus: [{ stat: 'MAGIC_ATTACK', value: 4 }] }
    ],
    sets: []
  };
  let lastEvalCodeByPort = {};
  const service = createCardBookService({
    loadProfiles: () => profiles,
    evalProfilePort: async (port, code) => {
      lastEvalCodeByPort[port] = code;
      if (code.includes('__isCardBookBusy = true')) {
        return { success: true, result: { ok: true, action: 'no_matching_listing', missIds: [], searchedCount: 1, zeny: 2000000, collection: col } };
      }
      return { success: true, result: { ok: true, charName: port === 49921 ? 'Hunter' : 'Wizard', zeny: 2000000, inGame: true, busy: [], collection: col, bagItems: [] } };
    },
    getCardPriceMap: () => ({ 94001: { lowestPrice: 200000 }, 94002: { lowestPrice: 200000 } }),
    getGameItems: async () => ({ cards: [{ id: 94001, album: [{ stat: 'MELEE_ATTACK', value: 3 }] }] }),
    isBusy: () => false,
    configFile: file
  });
  try {
    // Before scan: statGroups uses cache fallback with canonical zero-count groups preserved
    const g0 = await callRoute(service, 'GET', '/api/card-book');
    assert.ok(Array.isArray(g0.json.statGroups));
    assert.equal(g0.json.statGroups.find(g => g.id === 'ATK').count, 1);

    // Set global mode=stats, selectedStats=[] -> FAIL-CLOSED!
    await callRoute(service, 'POST', '/api/card-book/scan-now', {});
    const setEmpty = await callRoute(service, 'POST', '/api/card-book/settings', { filterMode: 'stats', selectedStats: [] });
    assert.equal(setEmpty.json.settings.filterMode, 'stats');
    assert.deepEqual(setEmpty.json.settings.selectedStats, []);

    const h1FailClosed = await callRoute(service, 'POST', '/api/card-book/run-once', { profileId: 'h1' });
    assert.equal(h1FailClosed.json.success, true);
    assert.equal(h1FailClosed.json.result.action, 'no_stats_selected');
    assert.match(h1FailClosed.json.result.message, /กรุณาเลือก Stat อย่างน้อย 1 อย่าง/);

    // Override h1 -> ATK, w1 -> MATK
    await callRoute(service, 'POST', '/api/card-book/toggle', { profileId: 'h1', filterMode: 'stats', selectedStats: ['ATK'] });
    const tW = await callRoute(service, 'POST', '/api/card-book/toggle', { profileId: 'w1', filterMode: 'stats', selectedStats: ['MATK'] });
    const hRow = tW.json.state.profiles.find(p => p.profileId === 'h1');
    const wRow = tW.json.state.profiles.find(p => p.profileId === 'w1');
    assert.equal(hRow.effectiveFilterMode, 'stats');
    assert.deepEqual(hRow.effectiveSelectedStats, ['ATK']);
    assert.equal(hRow.filteredMissingCount, 1);
    assert.equal(hRow.unfilteredMissingCount, 2);
    assert.deepEqual(hRow.missingPreview.map(c => c.itemId), [94001]);
    assert.deepEqual(wRow.missingPreview.map(c => c.itemId), [94002]);

    // Clear w1 override via filterMode: null -> inherits global empty stats (fail-closed, 0 filteredMissing)
    const cleared = await callRoute(service, 'POST', '/api/card-book/toggle', { profileId: 'w1', filterMode: null });
    const wCleared = cleared.json.state.profiles.find(p => p.profileId === 'w1');
    assert.equal(wCleared.filterMode, null);
    assert.equal(wCleared.selectedStats, null);
    assert.equal(wCleared.effectiveFilterMode, 'stats');
    assert.equal(wCleared.filteredMissingCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
