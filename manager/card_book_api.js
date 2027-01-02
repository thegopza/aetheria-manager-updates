// manager/card_book_api.js — Auto Card Book Buyer & Depositor (ซื้อการ์ดยัดสมุดอัตโนมัติ)
//
// Features:
//   1. Reads live Card Book (`X.collection`) from each online game client via:
//      - cached `room.onMessage('collection', ...)` snapshot (`window.__latestCollection`), or
//      - cached `useSyncExternalStore` snapshot getter (`window.__pmCollectionSnapshotFn`), or
//      - briefly opening `CollectionWindow` (KeyB), reading its React Fiber hook, then closing it.
//   2. Computes missing cards (optionally including/excluding `album: 'night'`), earned permanent
//      stats (registered cards + completed sets), and cards already in bag ready to deposit.
//   3. Auto-deposits eligible 0-star unlocked missing cards already sitting in bag FIRST.
//   4. Searches Market using native `{ itemId, category: 'card', maxPrice, sort: 'price_asc' }`
//      strictly rejecting `mine`, active auctions, starred cards (`item.stars > 0`), and any
//      listing whose TOTAL `price` exceeds `maxPriceZeny` or `zeny - reserveZeny`.
//   5. Executes `buy` -> `collect_all` -> `collection_register` inside ONE atomic lock window
//      (`__isCardBookBusy`, `__planMarketBuyInFlight`, `pauseSniper`) so Auto-Sell, Plan buys,
//      and `bot_auto_update.js` reloads can never race or steal the card.
//
// REST API:
//   GET  /api/card-book
//   POST /api/card-book/settings   { maxPriceMillion?, reserveZeny?, buyCooldownSec?, depositExistingInBag?, includeNightAlbum?, filterMode?, selectedStats? }
//   POST /api/card-book/toggle     { profileId: "<id>" | "*", enabled?, maxPriceMillion?, filterMode?, selectedStats?, onlyOnline? }
//   POST /api/card-book/scan-now   { profileId?: "<id>" }
//   POST /api/card-book/run-once   { profileId: "<id>" }

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_FILE = path.join(__dirname, 'data', 'card_book_config.json');
const DEFAULT_MARKET_CACHE_FILE = path.join(__dirname, 'data', 'card_market_cache.json');

const DEFAULT_SETTINGS = {
  maxPriceMillion: 1,
  reserveZeny: 200000,
  buyCooldownSec: 20,
  depositExistingInBag: true,
  includeNightAlbum: true,
  filterMode: 'all',
  selectedStats: []
};

const MAX_SELECTED_STATS = 40;

const BOOK_STAT_GROUPS = [
  { id: 'ATK', label: 'ATK', keys: ['MELEE_ATTACK', 'ATK', 'ATK_PERCENT', 'MELEE_DAMAGE_PERCENT', 'RANGE_DAMAGE_PERCENT', 'PHYSICAL_DAMAGE_PERCENT', 'PHYSICAL_ATTACK'], prefixes: [] },
  { id: 'MATK', label: 'MATK', keys: ['MAGIC_ATTACK', 'MATK', 'MATK_PERCENT', 'MAGIC_DAMAGE_PERCENT'], prefixes: [] },
  { id: 'CRI', label: 'CRIT', keys: ['CRI', 'CRIT', 'CRIT_RATE', 'CRIT_DAMAGE', 'CRIT_DAMAGE_PERCENT'], prefixes: [] },
  { id: 'HP', label: 'Max HP', keys: ['MAXHP', 'MAX_HP', 'HP', 'MAXHP_PERCENT', 'HP_PERCENT'], prefixes: [] },
  { id: 'SP', label: 'Max SP', keys: ['MAXSP', 'MAX_SP', 'SP', 'MAXSP_PERCENT', 'SP_PERCENT'], prefixes: [] },
  { id: 'DEF', label: 'DEF', keys: ['MELEE_DEFENSE', 'DEF', 'DEF_PERCENT'], prefixes: [] },
  { id: 'MDEF', label: 'MDEF', keys: ['MAGIC_DEFENSE', 'MDEF', 'MDEF_PERCENT'], prefixes: [] },
  { id: 'HIT', label: 'HIT', keys: ['HIT', 'ACCURACY'], prefixes: [] },
  { id: 'FLEE', label: 'FLEE', keys: ['FLEE', 'DODGE'], prefixes: [] },
  { id: 'ASPD', label: 'ASPD', keys: ['ATK_SPEED_PERCENT', 'ASPD', 'ATTACK_SPEED'], prefixes: [] },
  { id: 'STR', label: 'STR', keys: ['STR'], prefixes: [] },
  { id: 'AGI', label: 'AGI', keys: ['AGI'], prefixes: [] },
  { id: 'VIT', label: 'VIT', keys: ['VIT'], prefixes: [] },
  { id: 'INT', label: 'INT', keys: ['INT'], prefixes: [] },
  { id: 'DEX', label: 'DEX', keys: ['DEX'], prefixes: [] },
  { id: 'LUK', label: 'LUK', keys: ['LUK'], prefixes: [] },
  { id: 'DMG_RED', label: 'ลดดาเมจ/บล็อก', keys: ['DAMAGE_REDUCTION', 'BLOCK_CHANCE', 'FREEZE_RESIST'], prefixes: ['RESIST_ELEMENT_', 'RESIST_RACE_', 'RESIST_SIZE_'] },
  { id: 'VS_BOSS', label: 'ตีบอส/ขนาด', keys: ['VS_BOSS', 'VS_SIZE_ALL'], prefixes: ['VS_RACE_', 'VS_ELEMENT_'] },
  { id: 'HEAL', label: 'ฮีล/ยา %', keys: ['HEAL_POWER', 'POTION_HEAL_PERCENT'], prefixes: [] }
];

const STAT_LABELS_TH = {
  MAXHP: 'Max HP',
  MAX_HP: 'Max HP',
  HP: 'HP',
  MAXHP_PERCENT: 'Max HP %',
  HP_PERCENT: 'HP %',
  MAXSP: 'Max SP',
  MAX_SP: 'Max SP',
  SP: 'SP',
  MAXSP_PERCENT: 'Max SP %',
  SP_PERCENT: 'SP %',
  MELEE_ATTACK: 'ATK',
  PHYSICAL_ATTACK: 'ATK',
  ATK: 'ATK',
  ATK_PERCENT: 'ATK %',
  MAGIC_ATTACK: 'MATK',
  MATK: 'MATK',
  MATK_PERCENT: 'MATK %',
  MELEE_DAMAGE_PERCENT: 'ดาเมจประชิด %',
  RANGE_DAMAGE_PERCENT: 'ดาเมจระยะไกล %',
  PHYSICAL_DAMAGE_PERCENT: 'ดาเมจกายภาพ %',
  MAGIC_DAMAGE_PERCENT: 'ดาเมจเวท %',
  MELEE_DEFENSE: 'DEF',
  DEF: 'DEF',
  DEF_PERCENT: 'DEF %',
  MAGIC_DEFENSE: 'MDEF',
  MDEF: 'MDEF',
  MDEF_PERCENT: 'MDEF %',
  HIT: 'HIT',
  ACCURACY: 'HIT',
  FLEE: 'FLEE',
  DODGE: 'FLEE',
  CRI: 'CRIT',
  CRIT: 'CRIT',
  CRIT_RATE: 'CRIT %',
  CRIT_DAMAGE: 'แรงคริ',
  CRIT_DAMAGE_PERCENT: 'แรงคริ %',
  ATK_SPEED_PERCENT: 'ASPD %',
  ASPD: 'ASPD',
  ATTACK_SPEED: 'ASPD',
  STR: 'STR',
  AGI: 'AGI',
  VIT: 'VIT',
  INT: 'INT',
  DEX: 'DEX',
  LUK: 'LUK',
  VS_BOSS: 'ดาเมจใส่บอส/MVP %',
  VS_SIZE_ALL: 'ดาเมจใส่ทุกขนาด %',
  DAMAGE_REDUCTION: 'ลดดาเมจ %',
  BLOCK_CHANCE: 'โอกาสบล็อก %',
  POTION_HEAL_PERCENT: 'ยาฟื้น HP/SP %',
  HEAL_POWER: 'พลังฮีล %',
  FREEZE_RESIST: 'ต้านแช่แข็ง %'
};

const BOOK_STAT_GROUP_MAP = new Map(BOOK_STAT_GROUPS.map(g => [g.id, g]));

const TICK_MS = 30 * 1000;
const MISS_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_CANDIDATES_PER_TICK = 6;
const MAX_HISTORY = 200;
const MISSING_PREVIEW_LIMIT = 80;

const BUSY_FLAGS = [
  '__isConsolidating',
  '__consolidationReceiverMode',
  '__consolidationPending',
  '__isNavigating',
  '__isWalkingToMap',
  '__isHumanizing',
  '__unexpectedTownWaiting',
  '__isRecovering',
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

function roundMillion(val) {
  return Math.round(Number(val) * 1000) / 1000;
}

function sanitizeFilterMode(val, fallback = 'all') {
  if (val === 'stats' || val === 'all') return val;
  return fallback === 'stats' ? 'stats' : 'all';
}

function sanitizeOptionalFilterMode(val) {
  if (val === 'stats' || val === 'all') return val;
  return null;
}

function sanitizeSelectedStats(raw, fallback = []) {
  const src = Array.isArray(raw) ? raw : (Array.isArray(fallback) ? fallback : []);
  const out = [];
  const seen = new Set();
  for (const item of src) {
    const key = String(item || '').trim().toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_SELECTED_STATS) break;
  }
  return out;
}

function formatStatLabel(stat) {
  const raw = String(stat || '').trim();
  if (!raw) return '';
  const up = raw.toUpperCase();
  if (STAT_LABELS_TH[up]) return STAT_LABELS_TH[up];
  if (up.startsWith('VS_ELEMENT_')) return `ดาเมจใส่ธาตุ ${up.slice('VS_ELEMENT_'.length)} %`;
  if (up.startsWith('VS_RACE_')) return `ดาเมจใส่เผ่า ${up.slice('VS_RACE_'.length)} %`;
  if (up.startsWith('VS_SIZE_')) return `ดาเมจใส่ขนาด ${up.slice('VS_SIZE_'.length)} %`;
  if (up.startsWith('RESIST_ELEMENT_')) return `ลดดาเมจจากธาตุ ${up.slice('RESIST_ELEMENT_'.length)} %`;
  if (up.startsWith('RESIST_RACE_')) return `ลดดาเมจจากเผ่า ${up.slice('RESIST_RACE_'.length)} %`;
  if (up.startsWith('RESIST_SIZE_')) return `ลดดาเมจจากขนาด ${up.slice('RESIST_SIZE_'.length)} %`;
  if (up.startsWith('ELEMENT_DAMAGE_')) return `ดาเมจธาตุ ${up.slice('ELEMENT_DAMAGE_'.length)} %`;
  return raw;
}

function getCardBookBonuses(card) {
  if (!card || typeof card !== 'object') return [];
  // ONLY read permanent book/deposit bonuses (`bonus` from live collection, `album` from game_items_cache).
  // NEVER read equip `attributes` or `specials`.
  if (Array.isArray(card.bonus)) return card.bonus;
  if (Array.isArray(card.album)) return card.album;
  return [];
}

function statKeyMatchesSelector(rawStatKey, selector) {
  const statKey = String(rawStatKey || '').trim().toUpperCase();
  const sel = String(selector || '').trim().toUpperCase();
  if (!statKey || !sel) return false;
  if (statKey === sel) return true;
  const grp = BOOK_STAT_GROUP_MAP.get(sel);
  if (grp) {
    if (grp.keys.includes(statKey)) return true;
    for (const pfx of grp.prefixes) {
      if (statKey.startsWith(pfx)) return true;
    }
  }
  return false;
}

function getMatchedStatGroups(bonusArr, selectedStats = []) {
  const list = Array.isArray(bonusArr) ? bonusArr : [];
  const sels = Array.isArray(selectedStats) && selectedStats.length > 0
    ? sanitizeSelectedStats(selectedStats)
    : BOOK_STAT_GROUPS.map(g => g.id);
  const matched = [];
  const seen = new Set();
  for (const b of list) {
    if (!b || !b.stat) continue;
    const val = Number(b.value);
    if (b.value !== undefined && (!Number.isFinite(val) || val === 0)) continue;
    const statKey = String(b.stat).trim().toUpperCase();
    for (const sel of sels) {
      if (seen.has(sel)) continue;
      if (statKeyMatchesSelector(statKey, sel)) {
        seen.add(sel);
        matched.push(sel);
      }
    }
  }
  return matched;
}

function cardMatchesStatFilter(card, filterMode = 'all', selectedStats = []) {
  if (sanitizeFilterMode(filterMode) !== 'stats') return true;
  const sels = sanitizeSelectedStats(selectedStats);
  // FAIL-CLOSED: stats mode with 0 selected stats matches ZERO cards
  if (sels.length === 0) return false;
  const bonuses = getCardBookBonuses(card);
  if (!bonuses.length) return false;
  for (const b of bonuses) {
    if (!b || !b.stat) continue;
    const val = Number(b.value);
    if (b.value !== undefined && (!Number.isFinite(val) || val === 0)) continue;
    const statKey = String(b.stat).trim().toUpperCase();
    for (const sel of sels) {
      if (statKeyMatchesSelector(statKey, sel)) return true;
    }
  }
  return false;
}

function resolveEffectiveFilter(settings, profileEntry) {
  const globalMode = sanitizeFilterMode(settings && settings.filterMode, 'all');
  const globalStats = sanitizeSelectedStats(settings && settings.selectedStats, []);
  const pMode = profileEntry ? sanitizeOptionalFilterMode(profileEntry.filterMode) : null;
  if (pMode === null) {
    return { filterMode: globalMode, selectedStats: globalMode === 'stats' ? globalStats : [] };
  }
  if (pMode === 'all') {
    return { filterMode: 'all', selectedStats: [] };
  }
  const pStats = profileEntry && Array.isArray(profileEntry.selectedStats)
    ? sanitizeSelectedStats(profileEntry.selectedStats, [])
    : globalStats;
  return { filterMode: 'stats', selectedStats: pStats };
}

function buildStatGroupsCatalog(cardsList) {
  const cards = Array.isArray(cardsList) ? cardsList : [];
  const counts = new Map();
  for (const g of BOOK_STAT_GROUPS) counts.set(g.id, 0);
  const extraKeys = new Map();

  for (const c of cards) {
    const bonuses = getCardBookBonuses(c);
    if (!bonuses.length) continue;
    const matchedIds = new Set();
    for (const b of bonuses) {
      if (!b || !b.stat) continue;
      const val = Number(b.value);
      if (b.value !== undefined && (!Number.isFinite(val) || val === 0)) continue;
      const key = String(b.stat).trim().toUpperCase();
      let matchedAnyGroup = false;
      for (const g of BOOK_STAT_GROUPS) {
        if (statKeyMatchesSelector(key, g.id)) {
          matchedIds.add(g.id);
          matchedAnyGroup = true;
        }
      }
      if (!matchedAnyGroup) {
        extraKeys.set(key, (extraKeys.get(key) || 0) + 1);
      }
    }
    for (const gid of matchedIds) {
      counts.set(gid, (counts.get(gid) || 0) + 1);
    }
  }

  const groups = BOOK_STAT_GROUPS.map(g => ({
    id: g.id,
    label: g.label,
    count: counts.get(g.id) || 0
  }));
  const extras = Array.from(extraKeys.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]) => ({
      id: key,
      label: formatStatLabel(key),
      count
    }));
  return groups.concat(extras);
}

function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = base && typeof base === 'object' ? base : DEFAULT_SETTINGS;
  const maxPriceMillion = roundMillion(
    clampNumber(src.maxPriceMillion, 0.01, 500, clampNumber(fb.maxPriceMillion, 0.01, 500, DEFAULT_SETTINGS.maxPriceMillion))
  );
  const reserveZeny = Math.round(
    clampNumber(src.reserveZeny, 0, 2000000000, clampNumber(fb.reserveZeny, 0, 2000000000, DEFAULT_SETTINGS.reserveZeny))
  );
  const buyCooldownSec = Math.round(
    clampNumber(src.buyCooldownSec, 5, 3600, clampNumber(fb.buyCooldownSec, 5, 3600, DEFAULT_SETTINGS.buyCooldownSec))
  );
  const depositExistingInBag = src.depositExistingInBag !== undefined
    ? Boolean(src.depositExistingInBag)
    : (fb.depositExistingInBag !== undefined ? Boolean(fb.depositExistingInBag) : DEFAULT_SETTINGS.depositExistingInBag);
  const includeNightAlbum = src.includeNightAlbum !== undefined
    ? Boolean(src.includeNightAlbum)
    : (fb.includeNightAlbum !== undefined ? Boolean(fb.includeNightAlbum) : DEFAULT_SETTINGS.includeNightAlbum);
  const filterMode = src.filterMode !== undefined
    ? sanitizeFilterMode(src.filterMode, fb.filterMode)
    : sanitizeFilterMode(fb.filterMode, DEFAULT_SETTINGS.filterMode);
  const selectedStats = src.selectedStats !== undefined
    ? sanitizeSelectedStats(src.selectedStats, [])
    : sanitizeSelectedStats(fb.selectedStats, DEFAULT_SETTINGS.selectedStats);

  return {
    maxPriceMillion,
    maxPriceZeny: Math.round(maxPriceMillion * 1000000),
    reserveZeny,
    buyCooldownSec,
    depositExistingInBag,
    includeNightAlbum,
    filterMode,
    selectedStats
  };
}

function sanitizeProfileEntry(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  let maxPriceMillion = null;
  if (r.maxPriceMillion !== null && r.maxPriceMillion !== undefined && r.maxPriceMillion !== '') {
    const n = Number(r.maxPriceMillion);
    if (Number.isFinite(n) && n > 0) {
      maxPriceMillion = roundMillion(clampNumber(n, 0.01, 500, 1));
    }
  }
  const filterMode = sanitizeOptionalFilterMode(r.filterMode);
  const selectedStats = Array.isArray(r.selectedStats)
    ? sanitizeSelectedStats(r.selectedStats, [])
    : null;
  const missCooldowns = {};
  if (r.missCooldowns && typeof r.missCooldowns === 'object') {
    for (const [k, v] of Object.entries(r.missCooldowns)) {
      const ts = Number(v);
      if (Number.isFinite(ts) && ts > 0) missCooldowns[String(k)] = ts;
    }
  }
  let cachedBook = null;
  if (r.cachedBook && typeof r.cachedBook === 'object' && Array.isArray(r.cachedBook.registered) && Array.isArray(r.cachedBook.cards)) {
    cachedBook = {
      registered: r.cachedBook.registered.map(Number).filter(Boolean),
      cards: r.cachedBook.cards,
      sets: Array.isArray(r.cachedBook.sets) ? r.cachedBook.sets : []
    };
  }
  return {
    enabled: Boolean(r.enabled),
    maxPriceMillion,
    filterMode,
    selectedStats,
    boughtCount: Math.max(0, Number(r.boughtCount) || 0),
    depositedCount: Math.max(0, Number(r.depositedCount) || 0),
    totalSpent: Math.max(0, Number(r.totalSpent) || 0),
    lastScanAt: Number(r.lastScanAt) || 0,
    lastAction: String(r.lastAction || ''),
    lastActionAt: Number(r.lastActionAt) || 0,
    lastError: String(r.lastError || ''),
    missCooldowns,
    cachedBook
  };
}

function formatBonusText(bonusArr) {
  if (!Array.isArray(bonusArr) || bonusArr.length === 0) return '';
  return bonusArr
    .filter(b => b && b.stat && Number.isFinite(Number(b.value)))
    .map(b => {
      const v = Number(b.value);
      return `${formatStatLabel(b.stat)} ${v >= 0 ? '+' : ''}${v}`;
    })
    .join(', ');
}

function computeBookStats(collection, includeNightAlbum = true) {
  const col = (collection && typeof collection === 'object') ? collection : {};
  const allCards = Array.isArray(col.cards) ? col.cards.filter(c => c && Number(c.itemId) > 0) : [];
  const allSets = Array.isArray(col.sets) ? col.sets.filter(Boolean) : [];
  const registeredSet = new Set((Array.isArray(col.registered) ? col.registered : []).map(Number).filter(Boolean));

  const eligibleCards = includeNightAlbum
    ? allCards
    : allCards.filter(c => c.album !== 'night');
  const registeredCards = eligibleCards.filter(c => registeredSet.has(Number(c.itemId)));
  const missingCards = eligibleCards.filter(c => !registeredSet.has(Number(c.itemId)));

  // Sum ALL permanent stats unlocked on the account (registered cards + completed sets)
  const statTotals = new Map();
  const addBonusList = (list) => {
    if (!Array.isArray(list)) return;
    for (const b of list) {
      if (!b || !b.stat) continue;
      const val = Number(b.value);
      if (!Number.isFinite(val) || val === 0) continue;
      const key = String(b.stat).trim();
      statTotals.set(key, (statTotals.get(key) || 0) + val);
    }
  };
  for (const c of allCards) {
    if (registeredSet.has(Number(c.itemId))) addBonusList(c.bonus);
  }
  for (const s of allSets) {
    if (s && s.complete === true) addBonusList(s.bonus);
  }
  const earnedStats = Array.from(statTotals.entries())
    .map(([stat, value]) => ({ stat, value: Math.round(value * 100) / 100 }))
    .sort((a, b) => a.stat.localeCompare(b.stat));

  return {
    registeredCount: registeredCards.length,
    totalCards: eligibleCards.length,
    missingCount: missingCards.length,
    missingCards,
    registeredSet,
    earnedStats
  };
}

function findBagEligibleCardSlots(bagItems, missingCards, filterMode = 'all', selectedStats = []) {
  const items = Array.isArray(bagItems) ? bagItems : [];
  const eligibleMissing = (Array.isArray(missingCards) ? missingCards : [])
    .filter(c => cardMatchesStatFilter(c, filterMode, selectedStats));
  const missingById = new Map(eligibleMissing.map(c => [Number(c.itemId), c]));
  const bestByItemId = new Map();

  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const itemId = Number(it.itemId ?? it.id);
    if (!itemId || !missingById.has(itemId)) continue;
    const qty = Number(it.qty ?? 1);
    if (!(qty > 0)) continue;
    if (Number(it.stars) > 0) continue; // Only 0-star cards can be deposited
    if (it.locked) continue; // Respect user locks
    const slot = Number(it.slot);
    if (!Number.isFinite(slot) || slot < 0) continue;
    const cand = {
      slot,
      itemId,
      qty,
      bound: Boolean(it.bound),
      card: missingById.get(itemId)
    };
    const prev = bestByItemId.get(itemId);
    // Prefer unbound over bound if both exist in bag
    if (!prev || (prev.bound && !cand.bound)) {
      bestByItemId.set(itemId, cand);
    }
  }

  return Array.from(bestByItemId.values());
}

function pickBestCardListing(listings, targetItemId, maxPriceZeny, spendable, serverNow = Date.now()) {
  const arr = Array.isArray(listings) ? listings : [];
  const tid = Number(targetItemId);
  const maxP = Number(maxPriceZeny) || 0;
  const budget = Number(spendable);
  const nowMs = Number(serverNow) || Date.now();
  if (!tid || maxP <= 0 || !Number.isFinite(budget) || budget <= 0) return null;

  const eligible = arr.filter(l => {
    if (!l || typeof l !== 'object') return false;
    if (l.mine) return false;
    const item = l.item;
    if (!item) return false;
    const iid = Number(item.itemId ?? item.id);
    if (iid !== tid) return false;
    if (Number(item.stars) > 0) return false; // Starred cards CANNOT be deposited into Card Book
    if (l.auctionEndsAt && Number(l.auctionEndsAt) > nowMs) return false; // Instant-buy only
    const totalPrice = Number(l.price) || 0;
    if (totalPrice <= 0) return false;
    if (totalPrice > maxP) return false; // Strictly enforce user maxPriceZeny on TOTAL listing price
    if (totalPrice > budget) return false; // Strictly enforce zeny - reserveZeny
    return true;
  });

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const aSingle = Number(a.qty || 1) === 1 ? 0 : 1;
    const bSingle = Number(b.qty || 1) === 1 ? 0 : 1;
    if (aSingle !== bSingle) return aSingle - bSingle;
    const dp = (Number(a.price) || 0) - (Number(b.price) || 0);
    if (dp !== 0) return dp;
    return (Number(a.listingId) || 0) - (Number(b.listingId) || 0);
  });

  return eligible[0];
}

function selectCandidateCards(missingCards, priceMap, effectiveMaxPriceZeny, missCooldowns, now, maxCount = MAX_CANDIDATES_PER_TICK, bagCardIds = new Set(), filterMode = 'all', selectedStats = []) {
  const list = Array.isArray(missingCards) ? missingCards : [];
  const prices = (priceMap && typeof priceMap === 'object') ? priceMap : {};
  const cooldowns = (missCooldowns && typeof missCooldowns === 'object') ? missCooldowns : {};
  const maxP = Number(effectiveMaxPriceZeny) || 0;
  const nowMs = Number(now) || Date.now();
  const bagSet = bagCardIds instanceof Set ? bagCardIds : new Set();

  if (sanitizeFilterMode(filterMode) === 'stats' && sanitizeSelectedStats(selectedStats).length === 0) {
    return [];
  }

  const candidates = [];
  for (const c of list) {
    if (!c || !Number(c.itemId)) continue;
    if (!cardMatchesStatFilter(c, filterMode, selectedStats)) continue;
    const iid = Number(c.itemId);
    if (bagSet.has(iid)) continue; // Already in bag — deposit step handles it for free
    const cdUntil = Number(cooldowns[iid] ?? cooldowns[String(iid)]) || 0;
    if (cdUntil > nowMs) continue;

    const p = prices[iid] || prices[String(iid)] || {};
    const lowest = Number(p.lowestPrice) || 0;
    const avg = Number(p.avgPrice) > 0 ? Number(p.avgPrice) : (Number(p.medianPrice) || 0);
    let tier = 2; // unknown price
    let sortPrice = Number.MAX_SAFE_INTEGER;
    if (lowest > 0 && lowest <= maxP) {
      tier = 0; // live listing under cap
      sortPrice = lowest;
    } else if (lowest === 0 && avg > 0 && avg <= maxP) {
      tier = 1; // historical avg under cap
      sortPrice = avg;
    } else if (lowest > maxP || avg > maxP) {
      tier = 3; // cached above cap (still probed occasionally when cheaper tiers exhausted)
      sortPrice = lowest > 0 ? lowest : avg;
    }
    candidates.push({ card: c, tier, sortPrice, iid });
  }

  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.sortPrice !== b.sortPrice) return a.sortPrice - b.sortPrice;
    return a.iid - b.iid;
  });

  return candidates.slice(0, Math.max(0, Number(maxCount) || 0)).map(x => x.card);
}

function buildMissingPreview(missingCards, priceMap, effectiveMaxPriceZeny, bagCardIds = new Set(), limit = MISSING_PREVIEW_LIMIT, filterMode = 'all', selectedStats = []) {
  const list = (Array.isArray(missingCards) ? missingCards : [])
    .filter(c => cardMatchesStatFilter(c, filterMode, selectedStats));
  const prices = (priceMap && typeof priceMap === 'object') ? priceMap : {};
  const maxP = Number(effectiveMaxPriceZeny) || 0;
  const bagSet = bagCardIds instanceof Set ? bagCardIds : new Set();
  const effMode = sanitizeFilterMode(filterMode);
  const effStats = sanitizeSelectedStats(selectedStats);

  let missingUnderLimitCount = 0;
  let missingInBagCount = 0;

  const rows = list.map(c => {
    const iid = Number(c.itemId);
    const p = prices[iid] || prices[String(iid)] || {};
    const lowestPrice = Number(p.lowestPrice) || 0;
    const inBag = bagSet.has(iid);
    const underLimit = Boolean(lowestPrice > 0 && maxP > 0 && lowestPrice <= maxP);
    if (inBag) missingInBagCount++;
    else if (underLimit) missingUnderLimitCount++;
    const bonus = getCardBookBonuses(c);
    return {
      itemId: iid,
      name: String(c.name || ''),
      album: c.album || null,
      bonus,
      bonusText: formatBonusText(bonus),
      matchedGroups: getMatchedStatGroups(bonus, effMode === 'stats' ? effStats : []),
      lowestPrice,
      inBag,
      underLimit
    };
  });

  rows.sort((a, b) => {
    if (a.inBag !== b.inBag) return a.inBag ? -1 : 1;
    if (a.underLimit !== b.underLimit) return a.underLimit ? -1 : 1;
    const ap = a.lowestPrice > 0 ? a.lowestPrice : Number.MAX_SAFE_INTEGER;
    const bp = b.lowestPrice > 0 ? b.lowestPrice : Number.MAX_SAFE_INTEGER;
    if (ap !== bp) return ap - bp;
    return a.name.localeCompare(b.name);
  });

  return {
    missingPreview: rows.slice(0, limit),
    missingUnderLimitCount,
    missingInBagCount
  };
}

// ---------------------------------------------------------------- persistence

function loadConfigFile(configFile) {
  try {
    if (fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const profiles = {};
        if (parsed.profiles && typeof parsed.profiles === 'object') {
          for (const [pid, entry] of Object.entries(parsed.profiles)) {
            if (pid) profiles[String(pid)] = sanitizeProfileEntry(entry);
          }
        }
        return {
          settings: sanitizeSettings(parsed.settings, DEFAULT_SETTINGS),
          profiles,
          history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : []
        };
      }
    }
  } catch (_) {}
  return {
    settings: sanitizeSettings(DEFAULT_SETTINGS),
    profiles: {},
    history: []
  };
}

function saveConfigFile(configFile, data) {
  try {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const payload = JSON.stringify({
      settings: sanitizeSettings(data.settings, DEFAULT_SETTINGS),
      profiles: data.profiles || {},
      history: (Array.isArray(data.history) ? data.history : []).slice(0, MAX_HISTORY)
    }, null, 2);
    const tmp = `${configFile}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, configFile);
    } catch (_) {
      fs.writeFileSync(configFile, payload, 'utf8');
    }
  } catch (_) {}
}

function loadMarketCachePricesFallback(cacheFile = DEFAULT_MARKET_CACHE_FILE) {
  try {
    if (fs.existsSync(cacheFile)) {
      const d = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (d && d.prices && typeof d.prices === 'object') return d.prices;
    }
  } catch (_) {}
  return {};
}

function readBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (_) { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

// ---------------------------------------------------------------- in-page eval snippets

// Shared helper embedded into both scan and buy/deposit eval snippets.
// Zero edits to bot.source.js required!
const IN_PAGE_COLLECTION_HELPERS = `
  const isValidCol = v => Boolean(v && typeof v === 'object' && Array.isArray(v.registered) && Array.isArray(v.cards));
  const getRoom = () => (typeof window.getGameRoom === 'function') ? window.getGameRoom() : window.__gameRoom;
  const attachCollectionHook = (room) => {
    if (!room || typeof room.onMessage !== 'function' || room.__pmCardBookHooked) return;
    room.__pmCardBookHooked = true;
    try {
      room.onMessage('collection', d => {
        if (isValidCol(d)) {
          window.__latestCollection = d;
          window.__latestCollectionAt = Date.now();
        }
      });
    } catch (_) {}
  };
  const scanCollectionWindowFiber = () => {
    const win = document.querySelector('.collection-window');
    if (!win) return null;
    const fk = Object.keys(win).find(k => k.startsWith('__reactFiber$'));
    if (!fk || !win[fk]) return null;
    const seen = new Set();
    const queue = [win[fk]];
    let found = null;
    let steps = 0;
    while (queue.length && !found && steps < 400) {
      const n = queue.shift();
      if (!n || seen.has(n)) continue;
      seen.add(n);
      steps++;
      let s = n.memoizedState;
      let hs = 0;
      while (s && hs++ < 35) {
        const q = s.queue;
        if (q && typeof q.getSnapshot === 'function') {
          try {
            if (/\\.collection\\b/.test(String(q.getSnapshot))) {
              const snap = q.getSnapshot();
              if (isValidCol(snap)) {
                window.__pmCollectionSnapshotFn = q.getSnapshot;
                found = snap;
                break;
              }
            }
          } catch (_) {}
        }
        const mv = s.memoizedState;
        if (mv && typeof mv === 'object') {
          if (isValidCol(mv.value)) { found = mv.value; break; }
          if (isValidCol(mv)) { found = mv; break; }
        }
        s = s.next;
      }
      if (found) break;
      if (n.return && steps < 60) queue.push(n.return);
      if (n.child) queue.push(n.child);
      if (n.sibling) queue.push(n.sibling);
    }
    return found;
  };
  const readLiveCollection = async (allowOpenWindow = true) => {
    const room = getRoom();
    if (room) attachCollectionHook(room);
    if (typeof window.__pmCollectionSnapshotFn === 'function') {
      try {
        const snap = window.__pmCollectionSnapshotFn();
        if (isValidCol(snap)) {
          window.__latestCollection = snap;
          return snap;
        }
      } catch (_) {}
    }
    if (isValidCol(window.__latestCollection)) return window.__latestCollection;
    const alreadyOpen = Boolean(document.querySelector('.collection-window'));
    if (alreadyOpen) {
      const colOpen = scanCollectionWindowFiber();
      if (isValidCol(colOpen)) {
        window.__latestCollection = colOpen;
        return colOpen;
      }
    }
    if (!allowOpenWindow) return null;
    const activeEl = document.activeElement;
    if (activeEl && /^(INPUT|TEXTAREA|SELECT)$/i.test(activeEl.tagName)) return null;
    const getCollectionKeyCode = () => {
      try {
        const raw = localStorage.getItem('webgame.keybinds');
        if (raw) {
          const kb = JSON.parse(raw);
          const code = kb && kb['panel.collection'];
          if (typeof code === 'string' && code.trim()) return code.trim();
        }
      } catch (_) {}
      return 'KeyB';
    };
    const keyCodeToKey = (code) => /^Key([A-Z])$/.test(code) ? code.slice(3).toLowerCase() : (code === 'Escape' ? 'Escape' : code);
    const keyCodeToNum = (code) => /^Key([A-Z])$/.test(code) ? code.charCodeAt(3) : (code === 'Escape' ? 27 : 0);
    let openedByUs = false;
    try {
      if (!alreadyOpen) {
        openedByUs = true;
        const code = getCollectionKeyCode();
        const key = keyCodeToKey(code);
        const keyCode = keyCodeToNum(code);
        const evt = new KeyboardEvent('keydown', { key, code, keyCode, which: keyCode, bubbles: false, cancelable: true });
        window.dispatchEvent(evt);
        for (let i = 0; i < 20; i++) {
          if (document.querySelector('.collection-window')) break;
          await new Promise(r => setTimeout(r, 60));
        }
        await new Promise(r => setTimeout(r, 80));
      }
      const col = scanCollectionWindowFiber();
      if (isValidCol(col)) {
        window.__latestCollection = col;
        window.__latestCollectionAt = Date.now();
        return col;
      }
    } finally {
      if (openedByUs) {
        try {
          const closeBtn = document.querySelector('.collection-window .win-close');
          if (closeBtn) closeBtn.click();
          else if (document.querySelector('.collection-window')) {
            const esc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: false, cancelable: true });
            window.dispatchEvent(esc);
          }
        } catch (_) {}
      }
    }
    return isValidCol(window.__latestCollection) ? window.__latestCollection : null;
  };
  const readBagItems = () => {
    try {
      const inv = (typeof window.getLiveInventoryData === 'function' ? window.getLiveInventoryData(true) : null) || window.__latestInventory;
      return (inv && Array.isArray(inv.items)) ? inv.items.filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  };
  const readCharAndZeny = () => {
    const ch = (typeof window.getLiveCharacterData === 'function' ? window.getLiveCharacterData() : null) || window.__latestCharacterData || {};
    const me = (() => { try { const r = getRoom(); return r && r.state && r.state.players && r.state.players.get(r.sessionId); } catch (_) { return null; } })();
    const zeny = (typeof window.__currentZeny === 'number') ? window.__currentZeny : (typeof ch.zeny === 'number' ? ch.zeny : (me && typeof me.zeny === 'number' ? me.zeny : 0));
    const charName = String((document.querySelector('.hud-name') && document.querySelector('.hud-name').innerText) || ch.name || ch.charName || (me && me.name) || '').trim();
    const mapName = (() => { try { return (typeof window.__getClientLiveState === 'function' && window.__getClientLiveState().map) || ''; } catch (_) { return ''; } })();
    return { zeny: Number(zeny) || 0, charName, mapName, inGame: Boolean(charName && (!mapName || !String(mapName).startsWith('ไม่ทราบ'))) };
  };
`;

function buildScanProfileCode() {
  return `(async () => {
    ${IN_PAGE_COLLECTION_HELPERS}
    const room = getRoom();
    if (!room || !room.connection || room.connection.isOpen === false) {
      return { ok: false, reason: 'not-connected' };
    }
    const busyFlags = ${JSON.stringify(BUSY_FLAGS)};
    const activeBusy = busyFlags.filter(f => Boolean(window[f]));
    const allowOpen = activeBusy.length === 0;
    const col = await readLiveCollection(allowOpen);
    const info = readCharAndZeny();
    const rawBag = readBagItems();
    const cardIds = new Set((col && Array.isArray(col.cards) ? col.cards : []).map(c => Number(c.itemId)));
    const bagItems = rawBag
      .filter(it => it && (cardIds.has(Number(it.itemId ?? it.id)) || it.type === 'Card' || /\\bcard\\b|การ์ด/i.test(String(it.name || ''))))
      .map(it => ({
        slot: Number(it.slot),
        itemId: Number(it.itemId ?? it.id),
        name: String(it.name || ''),
        qty: Number(it.qty ?? 1) || 1,
        stars: Number(it.stars) || 0,
        locked: Boolean(it.locked),
        bound: Boolean(it.bound)
      }));
    return {
      ok: Boolean(col),
      reason: col ? null : (allowOpen ? 'collection-unavailable' : 'busy-skip-open'),
      charName: info.charName,
      zeny: info.zeny,
      inGame: info.inGame,
      busy: activeBusy,
      collection: col || null,
      bagItems
    };
  })()`;
}

function buildDepositAndBuyCode({
  depositExistingInBag = true,
  includeNightAlbum = true,
  candidates = [],
  skipItemIds = [],
  allowedItemIds = null,
  filterMode = 'all',
  selectedStats = [],
  maxPriceZeny = 1000000,
  reserveZeny = 200000
}) {
  const normFilterMode = sanitizeFilterMode(filterMode);
  const normSelectedStats = sanitizeSelectedStats(selectedStats);
  const hasAllowedFilter = Array.isArray(allowedItemIds);
  const allowedList = hasAllowedFilter ? allowedItemIds.map(Number).filter(Boolean) : null;
  const statGroupsObj = BOOK_STAT_GROUPS.map(g => ({ id: g.id, keys: g.keys, prefixes: g.prefixes }));
  return `(async () => {
    ${IN_PAGE_COLLECTION_HELPERS}
    const room = getRoom();
    if (!room || !room.connection || room.connection.isOpen === false) {
      return { ok: false, reason: 'not-connected' };
    }
    const busyFlags = ${JSON.stringify(BUSY_FLAGS)};
    for (const f of busyFlags) {
      if (window[f]) return { ok: false, busy: true, reason: f };
    }
    if (document.querySelector('.human-check')) {
      return { ok: false, busy: true, reason: 'human-check' };
    }

    const effFilterMode = ${JSON.stringify(normFilterMode)};
    const effSelectedStats = ${JSON.stringify(normSelectedStats)};
    if (effFilterMode === 'stats' && effSelectedStats.length === 0) {
      const infoEarly = readCharAndZeny();
      return { ok: true, action: 'no_stats_selected', missIds: [], charName: infoEarly.charName, zeny: infoEarly.zeny, collection: window.__latestCollection || null };
    }
    const statGroups = ${JSON.stringify(statGroupsObj)};
    const groupById = {};
    for (const g of statGroups) groupById[g.id] = g;
    const matchesStatFilterInPage = (card) => {
      if (effFilterMode !== 'stats') return true;
      if (!effSelectedStats.length) return false;
      const bonus = (card && Array.isArray(card.bonus)) ? card.bonus : ((card && Array.isArray(card.album)) ? card.album : []);
      if (!bonus.length) return false;
      for (const b of bonus) {
        if (!b || !b.stat) continue;
        const val = Number(b.value);
        if (b.value !== undefined && (!Number.isFinite(val) || val === 0)) continue;
        const sk = String(b.stat).trim().toUpperCase();
        for (const sel of effSelectedStats) {
          if (sk === sel) return true;
          const g = groupById[sel];
          if (g) {
            if (g.keys.includes(sk)) return true;
            for (const pfx of g.prefixes) { if (sk.startsWith(pfx)) return true; }
          }
        }
      }
      return false;
    };

    // Acquire atomic locks across Card Book, Plan Market buys, Sniper, and bot_auto_update
    window.__isCardBookBusy = true;
    window.__planMarketBuyInFlight = true;
    const cfg = window.__marketFilterConfig || (window.__marketFilterConfig = {});
    const sharedPause = typeof window.pauseSniper === 'function';
    const savedSniper = { autoBuy: cfg.autoBuy, sniperAlert: cfg.sniperAlert };
    if (sharedPause) window.pauseSniper();
    else { cfg.autoBuy = false; cfg.sniperAlert = false; }

    const awaitReply = (type, sendFn, ms, matchFn) => new Promise(resolve => {
      let unsub;
      const t = setTimeout(() => { if (typeof unsub === 'function') unsub(); resolve(null); }, ms);
      unsub = room.onMessage(type, msg => {
        if (matchFn && !matchFn(msg)) return;
        clearTimeout(t);
        if (typeof unsub === 'function') unsub();
        resolve(msg);
      });
      try { sendFn(); } catch (_) { clearTimeout(t); if (typeof unsub === 'function') unsub(); resolve(null); }
    });

    const waitRegisterConfirm = async (itemId, slot, beforeQty, ms = 2600) => {
      const start = Date.now();
      let gotCol = null;
      let unsub;
      try {
        try {
          unsub = room.onMessage('collection', msg => {
            if (isValidCol(msg)) {
              window.__latestCollection = msg;
              window.__latestCollectionAt = Date.now();
              if (Array.isArray(msg.registered) && msg.registered.map(Number).includes(Number(itemId))) {
                gotCol = msg;
              }
            }
          });
        } catch (_) {}
        try {
          room.send('collection_register', { slot: Number(slot) });
        } catch (_) {
          return { verified: false, collection: null };
        }
        while (Date.now() - start < ms) {
          if (gotCol) return { verified: true, collection: gotCol };
          if (isValidCol(window.__latestCollection) && window.__latestCollection.registered.map(Number).includes(Number(itemId))) {
            return { verified: true, collection: window.__latestCollection };
          }
          const nowItems = readBagItems();
          const sameSlot = nowItems.find(it => Number(it.slot) === Number(slot) && Number(it.itemId ?? it.id) === Number(itemId));
          const nowQty = sameSlot ? (Number(sameSlot.qty ?? 1) || 0) : 0;
          if (beforeQty > 0 && nowQty < beforeQty) {
            return { verified: true, collection: window.__latestCollection || null };
          }
          await new Promise(r => setTimeout(r, 120));
        }
        const verified = isValidCol(window.__latestCollection) && window.__latestCollection.registered.map(Number).includes(Number(itemId));
        return { verified, collection: window.__latestCollection || null };
      } finally {
        if (typeof unsub === 'function') {
          try { unsub(); } catch (_) {}
        }
      }
    };

    const findDepositSlot = (items, targetItemId) => {
      const matches = (items || []).filter(it =>
        it &&
        Number(it.itemId ?? it.id) === Number(targetItemId) &&
        Number(it.qty ?? 1) > 0 &&
        !(Number(it.stars) > 0) &&
        !it.locked &&
        Number.isFinite(Number(it.slot))
      );
      if (!matches.length) return null;
      matches.sort((a, b) => (a.bound ? 1 : 0) - (b.bound ? 1 : 0));
      return matches[0];
    };

    try {
      const col = await readLiveCollection(true);
      if (!isValidCol(col)) {
        return { ok: false, reason: 'collection-unavailable' };
      }
      const info = readCharAndZeny();
      const includeNight = ${JSON.stringify(Boolean(includeNightAlbum))};
      const depositExisting = ${JSON.stringify(Boolean(depositExistingInBag))};
      const maxPrice = ${Number(maxPriceZeny) || 1000000};
      const reserve = ${Math.max(0, Number(reserveZeny) || 0)};
      const candidateList = ${JSON.stringify(candidates.map(c => ({ itemId: Number(c.itemId), name: String(c.name || ''), bonus: getCardBookBonuses(c), album: c.album || null })))};
      const skipSet = new Set(${JSON.stringify((Array.isArray(skipItemIds) ? skipItemIds : []).map(Number).filter(Boolean))});
      const hasAllowedIds = ${JSON.stringify(hasAllowedFilter)};
      const allowedSet = hasAllowedIds ? new Set(${JSON.stringify(allowedList || [])}) : null;

      const ownedSet = new Set(col.registered.map(Number).filter(Boolean));
      const eligibleMissing = col.cards.filter(c => {
        const iid = Number(c && c.itemId);
        if (!(iid > 0) || !(includeNight || c.album !== 'night') || ownedSet.has(iid) || skipSet.has(iid)) return false;
        if (allowedSet && !allowedSet.has(iid)) return false;
        if (!matchesStatFilterInPage(c)) return false;
        return true;
      });

      // Step 1: Deposit any eligible 0-star unlocked missing card already in bag (free stats!)
      if (depositExisting && eligibleMissing.length > 0) {
        const bag = readBagItems();
        for (const mc of eligibleMissing) {
          const hit = findDepositSlot(bag, mc.itemId);
          if (!hit) continue;
          const beforeQty = Number(hit.qty ?? 1) || 1;
          const reg = await waitRegisterConfirm(mc.itemId, hit.slot, beforeQty, 2600);
          if (reg.verified) {
            return {
              ok: true,
              action: 'deposited_from_bag',
              itemId: Number(mc.itemId),
              name: String(mc.name || ''),
              bonus: Array.isArray(mc.bonus) ? mc.bonus : [],
              album: mc.album || null,
              price: 0,
              deposited: true,
              missIds: [],
              charName: info.charName,
              zeny: readCharAndZeny().zeny,
              collection: reg.collection || col
            };
          }
        }
      }

      // Step 2: Buy cheapest instant-buy 0-star missing card under cap & reserve
      const spendable = info.zeny - reserve;
      if (spendable <= 0) {
        return { ok: true, action: 'insufficient_zeny', missIds: [], charName: info.charName, zeny: info.zeny, collection: col };
      }
      if (!candidateList.length) {
        return { ok: true, action: 'no_candidates', missIds: [], charName: info.charName, zeny: info.zeny, collection: col };
      }

      const missIds = [];
      let searchedCount = 0;

      for (let i = 0; i < candidateList.length; i++) {
        const cand = candidateList[i];
        if (!cand || !cand.itemId || ownedSet.has(Number(cand.itemId)) || skipSet.has(Number(cand.itemId))) continue;
        if (allowedSet && !allowedSet.has(Number(cand.itemId))) continue;
        if (!matchesStatFilterInPage(cand)) continue;
        if (i > 0) await new Promise(r => setTimeout(r, 320));
        searchedCount++;

        const searchRes = await awaitReply('market_results', () => {
          room.send('market', {
            op: 'search',
            filters: {
              itemId: Number(cand.itemId),
              category: 'card',
              maxPrice: maxPrice,
              sort: 'price_asc',
              page: 0
            }
          });
        }, 3200);

        const listings = (searchRes && Array.isArray(searchRes.listings)) ? searchRes.listings : [];
        const serverNow = (searchRes && Number(searchRes.now) > 0) ? Number(searchRes.now) : Date.now();
        const curInfo = readCharAndZeny();
        const curSpendable = curInfo.zeny - reserve;

        const eligible = listings.filter(l => {
          if (!l || l.mine || !l.item) return false;
          const iid = Number(l.item.itemId ?? l.item.id);
          if (iid !== Number(cand.itemId)) return false;
          if (Number(l.item.stars) > 0) return false;
          if (l.auctionEndsAt && Number(l.auctionEndsAt) > serverNow) return false;
          const total = Number(l.price) || 0;
          if (total <= 0 || total > maxPrice || total > curSpendable) return false;
          return true;
        });

        eligible.sort((a, b) => {
          const aSingle = Number(a.qty || 1) === 1 ? 0 : 1;
          const bSingle = Number(b.qty || 1) === 1 ? 0 : 1;
          if (aSingle !== bSingle) return aSingle - bSingle;
          const dp = (Number(a.price) || 0) - (Number(b.price) || 0);
          if (dp !== 0) return dp;
          return (Number(a.listingId) || 0) - (Number(b.listingId) || 0);
        });

        const best = eligible[0] || null;
        if (!best) {
          missIds.push(Number(cand.itemId));
          continue;
        }

        // Re-verify live Zeny right before sending buy
        const beforeInfo = readCharAndZeny();
        const buyPrice = Number(best.price) || 0;
        if (buyPrice <= 0 || buyPrice > maxPrice || (beforeInfo.zeny - reserve) < buyPrice) {
          return { ok: true, action: 'insufficient_zeny', missIds, searchedCount, charName: beforeInfo.charName, zeny: beforeInfo.zeny, collection: col };
        }

        const beforeBag = readBagItems();
        const beforeTotalQty = beforeBag
          .filter(it => it && Number(it.itemId ?? it.id) === Number(cand.itemId) && !(Number(it.stars) > 0) && !it.locked)
          .reduce((sum, it) => sum + (Number(it.qty ?? 1) || 1), 0);

        const doneMsg = await awaitReply('market_done', () => {
          room.send('market', {
            op: 'buy',
            listingId: Number(best.listingId),
            price: buyPrice,
            pay: 'zeny'
          });
        }, 4500);

        await new Promise(r => setTimeout(r, 400));
        try { room.send('market', { op: 'collect_all' }); } catch (_) {}

        let slotToRegister = null;
        let retriedCollect = false;
        const collectStart = Date.now();
        while (Date.now() - collectStart < 2800) {
          const curBag = readBagItems();
          const curTotalQty = curBag
            .filter(it => it && Number(it.itemId ?? it.id) === Number(cand.itemId) && !(Number(it.stars) > 0) && !it.locked)
            .reduce((sum, it) => sum + (Number(it.qty ?? 1) || 1), 0);
          if (curTotalQty > beforeTotalQty) {
            slotToRegister = findDepositSlot(curBag, cand.itemId);
            if (slotToRegister) break;
          }
          if (!retriedCollect && Date.now() - collectStart > 1200) {
            retriedCollect = true;
            try { room.send('market', { op: 'collect_all' }); } catch (_) {}
          }
          await new Promise(r => setTimeout(r, 200));
        }

        // Check whether buy actually succeeded (if neither doneMsg nor bag qty nor zeny drop happened, listing was likely sniped)
        const afterBuyInfo = readCharAndZeny();
        const zenyDropped = beforeInfo.zeny > 0 && afterBuyInfo.zeny < beforeInfo.zeny;
        if (!slotToRegister && !zenyDropped && doneMsg && doneMsg.ok === false) {
          missIds.push(Number(cand.itemId));
          continue;
        }
        if (!slotToRegister && !zenyDropped) {
          // Wait one moment to confirm whether delivery arrived late (strictly require qty increase!)
          const lateBag = readBagItems();
          const lateTotalQty = lateBag
            .filter(it => it && Number(it.itemId ?? it.id) === Number(cand.itemId) && !(Number(it.stars) > 0) && !it.locked)
            .reduce((sum, it) => sum + (Number(it.qty ?? 1) || 1), 0);
          const lateHit = lateTotalQty > beforeTotalQty ? findDepositSlot(lateBag, cand.itemId) : null;
          if (!lateHit) {
            missIds.push(Number(cand.itemId));
            continue;
          }
          slotToRegister = lateHit;
        }

        let deposited = false;
        let finalCol = window.__latestCollection || col;
        if (slotToRegister) {
          const reg = await waitRegisterConfirm(cand.itemId, slotToRegister.slot, Number(slotToRegister.qty ?? 1) || 1, 2600);
          deposited = Boolean(reg.verified);
          if (reg.collection) finalCol = reg.collection;
        }

        return {
          ok: true,
          action: deposited ? 'bought_and_deposited' : 'bought_pending_deposit',
          itemId: Number(cand.itemId),
          name: String(cand.name || ''),
          bonus: Array.isArray(cand.bonus) ? cand.bonus : [],
          album: cand.album || null,
          price: buyPrice,
          listingId: Number(best.listingId),
          deposited,
          missIds,
          searchedCount,
          charName: afterBuyInfo.charName,
          zeny: afterBuyInfo.zeny,
          collection: finalCol
        };
      }

      return {
        ok: true,
        action: 'no_matching_listing',
        missIds,
        searchedCount,
        charName: info.charName,
        zeny: readCharAndZeny().zeny,
        collection: col
      };
    } finally {
      if (sharedPause) window.resumeSniper();
      else setTimeout(() => { cfg.autoBuy = savedSniper.autoBuy; cfg.sniperAlert = savedSniper.sniperAlert; }, 400);
      window.__planMarketBuyInFlight = false;
      window.__isCardBookBusy = false;
    }
  })()`;
}

// ---------------------------------------------------------------- service factory

function isJailMapName(mapName) {
  const s = String(mapName || '');
  if (!s || /คุกใต้ดิน/i.test(s)) return false;
  return /คุก|เรือนจำ|\bprison\b|\bjail\b/i.test(s);
}

function normAccountKey(profile) {
  return String((profile && profile.account) || '').trim().toLowerCase();
}

function isConnErrorMessage(msg) {
  return /ECONNREFUSED|ECONNRESET|socket hang up|No debug port|Timeout|not-connected|fetch failed|offline/i.test(String(msg || ''));
}

function createCardBookService({
  loadProfiles,
  evalProfilePort,
  queryProfileState,
  getCardPriceMap,
  getGameItems,
  isBusy,
  configFile = DEFAULT_CONFIG_FILE,
  clock = () => Date.now()
}) {
  let store = loadConfigFile(configFile);
  let timer = null;
  let ticking = false;
  const runtimeByProfile = new Map(); // pid -> { zeny, charName, online, inGame, busy, isJailed, bagCardIds: Set<number> }
  const profileInFlight = new Set();
  const accountInFlight = new Set();
  const accountPendingCardUntil = new Map(); // accKey -> Map<itemId, expiresAt>

  const persist = () => saveConfigFile(configFile, store);

  function getAccountSkipItemIds(accKey, now) {
    const out = new Set();
    if (!accKey) return out;
    const pendMap = accountPendingCardUntil.get(accKey);
    if (pendMap) {
      for (const [iid, until] of pendMap.entries()) {
        if (until > now) out.add(Number(iid));
        else pendMap.delete(iid);
      }
    }
    return out;
  }

  function markAccountPendingCard(accKey, itemId, untilMs) {
    if (!accKey || !itemId) return;
    if (!accountPendingCardUntil.has(accKey)) accountPendingCardUntil.set(accKey, new Map());
    accountPendingCardUntil.get(accKey).set(Number(itemId), untilMs);
  }

  function clearAccountPendingCard(accKey, itemId) {
    if (!accKey || !itemId) return;
    const m = accountPendingCardUntil.get(accKey);
    if (m) m.delete(Number(itemId));
  }

  function propagateRegisteredToAccountSiblings(profile, itemId, allProfiles) {
    const iid = Number(itemId);
    const accKey = normAccountKey(profile);
    if (!accKey || !iid) return;
    clearAccountPendingCard(accKey, iid);
    const profiles = allProfiles || ((typeof loadProfiles === 'function' ? loadProfiles() : []) || []);
    for (const sib of profiles) {
      if (!sib || !sib.id) continue;
      if (normAccountKey(sib) !== accKey) continue;
      const se = store.profiles[String(sib.id)];
      if (se && se.cachedBook && Array.isArray(se.cachedBook.registered)) {
        if (!se.cachedBook.registered.map(Number).includes(iid)) {
          se.cachedBook.registered.push(iid);
        }
      }
    }
  }

  async function resolveLiveState(profile) {
    if (!profile || !profile.debugPort) {
      return { known: true, online: false, inGame: false, zeny: 0, charName: '', isJailed: Boolean(profile && profile.isJailed) };
    }
    if (typeof queryProfileState !== 'function') {
      return { known: false, online: true, inGame: true, zeny: 0, charName: '', isJailed: Boolean(profile.isJailed) };
    }
    try {
      const live = await queryProfileState(profile);
      if (!live || live.error) {
        return { known: true, online: false, inGame: false, zeny: 0, charName: '', isJailed: Boolean(profile.isJailed) };
      }
      const online = Boolean(live.online || live.isOnline || live.charName || live.screenPhase);
      const inGame = Boolean(online && (!live.screenPhase || live.screenPhase === 'in_game'));
      const mapStr = String(live.map || live.currentMap || '');
      const zenyVal = typeof live.zeny === 'number' ? live.zeny : (Number(live.zeny) || 0);
      return {
        known: true,
        online,
        inGame,
        zeny: zenyVal,
        charName: String(live.charName || ''),
        isJailed: Boolean(profile.isJailed || isJailMapName(mapStr))
      };
    } catch (_) {
      return { known: true, online: false, inGame: false, zeny: 0, charName: '', isJailed: Boolean(profile.isJailed) };
    }
  }

  function getOrCreateProfileEntry(pid) {
    const key = String(pid || '').trim();
    if (!store.profiles[key]) {
      store.profiles[key] = sanitizeProfileEntry({});
    }
    return store.profiles[key];
  }

  function getPriceMap() {
    if (typeof getCardPriceMap === 'function') {
      try {
        const m = getCardPriceMap();
        if (m && typeof m === 'object') return m;
      } catch (_) {}
    }
    return loadMarketCachePricesFallback();
  }

  function pushHistory(evt) {
    const entry = {
      ts: clock(),
      profileId: String(evt.profileId || ''),
      charName: String(evt.charName || ''),
      type: String(evt.type || 'info'),
      cardId: Number(evt.cardId) || 0,
      cardName: String(evt.cardName || ''),
      price: Math.max(0, Number(evt.price) || 0),
      bonusText: String(evt.bonusText || ''),
      message: String(evt.message || '')
    };
    store.history.unshift(entry);
    if (store.history.length > MAX_HISTORY) store.history.length = MAX_HISTORY;
  }

  async function scanProfile(profile, opts = {}) {
    if (!profile || !profile.id) return { ok: false, reason: 'invalid-profile' };
    const pid = String(profile.id);
    const entry = getOrCreateProfileEntry(pid);
    const prevRt = runtimeByProfile.get(pid) || {};
    if (!profile.debugPort) {
      runtimeByProfile.set(pid, Object.assign({}, prevRt, { online: false, inGame: false, busy: false }));
      return { ok: false, reason: 'offline' };
    }
    try {
      const evalRes = await evalProfilePort(profile.debugPort, buildScanProfileCode(), 9000);
      const r = (evalRes && evalRes.result && typeof evalRes.result === 'object') ? evalRes.result : null;
      if (!r) {
        const errMsg = (evalRes && evalRes.error) ? String(evalRes.error) : 'no-response';
        if (isConnErrorMessage(errMsg)) {
          runtimeByProfile.set(pid, Object.assign({}, prevRt, { online: false, inGame: false, busy: false }));
          if (!opts.bulk) entry.lastError = errMsg;
        } else {
          entry.lastError = errMsg;
        }
        return { ok: false, reason: errMsg };
      }
      if (r.reason === 'not-connected') {
        runtimeByProfile.set(pid, { online: false, inGame: false, busy: false, zeny: 0, charName: r.charName || '', bagCardIds: new Set() });
        return { ok: false, reason: 'not-connected' };
      }

      const bagCardIds = new Set();
      if (Array.isArray(r.bagItems)) {
        for (const it of r.bagItems) {
          if (it && !(Number(it.stars) > 0) && !it.locked && Number(it.qty ?? 1) > 0 && Number(it.itemId) > 0) {
            bagCardIds.add(Number(it.itemId));
          }
        }
      }

      runtimeByProfile.set(pid, {
        online: true,
        inGame: Boolean(r.inGame),
        busy: Array.isArray(r.busy) && r.busy.length > 0,
        zeny: Number(r.zeny) || 0,
        charName: String(r.charName || ''),
        bagCardIds
      });

      if (r.ok && r.collection && Array.isArray(r.collection.registered) && Array.isArray(r.collection.cards)) {
        entry.cachedBook = {
          registered: r.collection.registered.map(Number).filter(Boolean),
          cards: r.collection.cards,
          sets: Array.isArray(r.collection.sets) ? r.collection.sets : []
        };
        const accKey = normAccountKey(profile);
        if (accKey) {
          const allProfiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
          for (const iid of entry.cachedBook.registered) {
            propagateRegisteredToAccountSiblings(profile, iid, allProfiles);
          }
        }
        entry.lastScanAt = clock();
        entry.lastError = '';
        persist();
        return { ok: true, collection: entry.cachedBook, bagCardIds, zeny: Number(r.zeny) || 0 };
      }

      entry.lastError = String(r.reason || 'collection-unavailable');
      return { ok: false, reason: entry.lastError };
    } catch (err) {
      const errMsg = String(err && err.message || err);
      if (isConnErrorMessage(errMsg)) {
        runtimeByProfile.set(pid, Object.assign({}, prevRt, { online: false, inGame: false, busy: false }));
        if (!opts.bulk) entry.lastError = errMsg;
      } else {
        entry.lastError = errMsg;
      }
      return { ok: false, reason: errMsg };
    }
  }

  async function runOneCycleForProfile(profile, opts = {}) {
    if (!profile || !profile.id) return { ok: false, error: 'ไม่พบโปรไฟล์' };
    const pid = String(profile.id);
    const accKey = normAccountKey(profile);
    if (profileInFlight.has(pid)) return { ok: false, busy: true, error: 'กำลังทำงานอยู่' };
    if (accKey && accountInFlight.has(accKey)) {
      return { ok: false, busy: true, error: 'อีกตัวละครในไอดีเดียวกันกำลังซื้อ/ยัดการ์ดอยู่' };
    }
    if (!profile.debugPort) return { ok: false, error: 'จอเกมออฟไลน์' };
    if (profile.isJailed) return { ok: false, error: 'ตัวละครอยู่ในคุก' };
    if (!opts.manual && typeof isBusy === 'function' && isBusy()) {
      return { ok: false, busy: true, error: 'ระบบกำลังอัปเดตหรือรวมเงิน' };
    }

    const entry = getOrCreateProfileEntry(pid);
    const now = clock();
    if (!opts.manual && entry.lastActionAt > 0 && now - entry.lastActionAt < (store.settings.buyCooldownSec * 1000)) {
      return { ok: false, cooldown: true, error: 'อยู่ในช่วงคูลดาวน์' };
    }

    profileInFlight.add(pid);
    if (accKey) accountInFlight.add(accKey);
    try {
      // Check live online / jailed state when queryProfileState is wired
      if (typeof queryProfileState === 'function') {
        const live = await resolveLiveState(profile);
        const prevRt = runtimeByProfile.get(pid) || {};
        runtimeByProfile.set(pid, Object.assign({}, prevRt, {
          online: live.online,
          inGame: live.inGame,
          zeny: live.zeny || prevRt.zeny || 0,
          charName: live.charName || prevRt.charName || '',
          isJailed: live.isJailed
        }));
        if (!live.online) return { ok: false, error: 'จอเกมออฟไลน์' };
        if (live.isJailed) return { ok: false, error: 'ตัวละครอยู่ในคุก' };
      }

      // Ensure we have a fresh snapshot if cachedBook is empty
      if (!entry.cachedBook) {
        const sc = await scanProfile(profile, { bulk: !opts.manual });
        if (!sc.ok && !entry.cachedBook) {
          return { ok: false, error: sc.reason || 'ไม่สามารถอ่านสมุดการ์ดได้' };
        }
      }

      const rt = runtimeByProfile.get(pid) || {};
      const effFilter = resolveEffectiveFilter(store.settings, entry);
      if (effFilter.filterMode === 'stats' && effFilter.selectedStats.length === 0) {
        entry.lastAction = 'กรุณาเลือก Stat อย่างน้อย 1 อย่าง';
        entry.lastError = '';
        persist();
        return { ok: true, action: 'no_stats_selected', missIds: [], message: entry.lastAction };
      }

      const effectiveMaxPriceZeny = Math.round(
        (entry.maxPriceMillion !== null ? entry.maxPriceMillion : store.settings.maxPriceMillion) * 1000000
      );
      const bookStats = computeBookStats(entry.cachedBook, store.settings.includeNightAlbum);
      const pendingSkipIds = getAccountSkipItemIds(accKey, now);
      const filteredMissing = bookStats.missingCards.filter(c => {
        const iid = Number(c.itemId);
        if (pendingSkipIds.size > 0 && pendingSkipIds.has(iid)) return false;
        return cardMatchesStatFilter(c, effFilter.filterMode, effFilter.selectedStats);
      });
      const priceMap = getPriceMap();
      const bagSkipSet = store.settings.depositExistingInBag ? (rt.bagCardIds || new Set()) : new Set();
      const candidates = selectCandidateCards(
        filteredMissing,
        priceMap,
        effectiveMaxPriceZeny,
        entry.missCooldowns,
        now,
        MAX_CANDIDATES_PER_TICK,
        bagSkipSet,
        effFilter.filterMode,
        effFilter.selectedStats
      );

      const evalRes = await evalProfilePort(
        profile.debugPort,
        buildDepositAndBuyCode({
          depositExistingInBag: store.settings.depositExistingInBag,
          includeNightAlbum: store.settings.includeNightAlbum,
          candidates,
          skipItemIds: Array.from(pendingSkipIds),
          allowedItemIds: filteredMissing.map(c => Number(c.itemId)),
          filterMode: effFilter.filterMode,
          selectedStats: effFilter.selectedStats,
          maxPriceZeny: effectiveMaxPriceZeny,
          reserveZeny: store.settings.reserveZeny
        }),
        45000
      );

      const r = (evalRes && evalRes.result && typeof evalRes.result === 'object') ? evalRes.result : null;
      if (!r) {
        const errMsg = (evalRes && evalRes.error) ? String(evalRes.error) : 'no-response';
        if (isConnErrorMessage(errMsg)) {
          runtimeByProfile.set(pid, Object.assign({}, rt, { online: false, inGame: false, busy: false }));
          if (opts.manual) entry.lastError = errMsg;
        } else {
          entry.lastError = errMsg;
          persist();
        }
        return { ok: false, error: errMsg };
      }

      if (r.collection && Array.isArray(r.collection.registered) && Array.isArray(r.collection.cards)) {
        entry.cachedBook = {
          registered: r.collection.registered.map(Number).filter(Boolean),
          cards: r.collection.cards,
          sets: Array.isArray(r.collection.sets) ? r.collection.sets : []
        };
        entry.lastScanAt = clock();
      }

      if (Array.isArray(r.missIds) && r.missIds.length > 0) {
        const until = clock() + MISS_COOLDOWN_MS;
        for (const mid of r.missIds) {
          entry.missCooldowns[String(mid)] = until;
        }
      }

      if (r.zeny !== undefined || r.charName) {
        const prevRt = runtimeByProfile.get(pid) || {};
        runtimeByProfile.set(pid, Object.assign({}, prevRt, {
          online: r.reason !== 'not-connected',
          inGame: r.reason !== 'not-connected',
          zeny: r.zeny !== undefined ? Number(r.zeny) || 0 : (prevRt.zeny || 0),
          charName: r.charName || prevRt.charName || ''
        }));
      }

      if (!r.ok) {
        if (r.reason === 'not-connected') {
          runtimeByProfile.set(pid, Object.assign({}, runtimeByProfile.get(pid) || {}, { online: false, inGame: false, busy: false }));
        }
        entry.lastError = String(r.reason || 'failed');
        persist();
        return { ok: false, busy: Boolean(r.busy), error: entry.lastError };
      }

      const charLabel = r.charName || profile.lastCharName || profile.characterName || profile.name || pid;
      const bonusText = formatBonusText(r.bonus);
      const tsNow = clock();

      if (r.action === 'deposited_from_bag') {
        entry.depositedCount += 1;
        entry.lastAction = `ยัดการ์ดจากกระเป๋า: ${r.name}${bonusText ? ` (${bonusText})` : ''}`;
        entry.lastActionAt = tsNow;
        entry.lastError = '';
        if (runtimeByProfile.get(pid)?.bagCardIds) runtimeByProfile.get(pid).bagCardIds.delete(Number(r.itemId));
        if (entry.cachedBook && Number(r.itemId) > 0 && !entry.cachedBook.registered.map(Number).includes(Number(r.itemId))) {
          entry.cachedBook.registered.push(Number(r.itemId));
        }
        propagateRegisteredToAccountSiblings(profile, r.itemId);
        pushHistory({
          profileId: pid,
          charName: charLabel,
          type: 'deposit',
          cardId: r.itemId,
          cardName: r.name,
          price: 0,
          bonusText,
          message: entry.lastAction
        });
      } else if (r.action === 'bought_and_deposited') {
        entry.boughtCount += 1;
        entry.depositedCount += 1;
        entry.totalSpent += Number(r.price) || 0;
        entry.lastAction = `ซื้อ+ยัดสมุด: ${r.name} ราคา ${(Number(r.price) || 0).toLocaleString()} z${bonusText ? ` (${bonusText})` : ''}`;
        entry.lastActionAt = tsNow;
        entry.lastError = '';
        if (entry.cachedBook && Number(r.itemId) > 0 && !entry.cachedBook.registered.map(Number).includes(Number(r.itemId))) {
          entry.cachedBook.registered.push(Number(r.itemId));
        }
        propagateRegisteredToAccountSiblings(profile, r.itemId);
        pushHistory({
          profileId: pid,
          charName: charLabel,
          type: 'buy_deposit',
          cardId: r.itemId,
          cardName: r.name,
          price: Number(r.price) || 0,
          bonusText,
          message: entry.lastAction
        });
      } else if (r.action === 'bought_pending_deposit') {
        entry.boughtCount += 1;
        entry.totalSpent += Number(r.price) || 0;
        entry.lastAction = `ซื้อแล้วรอยัดสมุด: ${r.name} ราคา ${(Number(r.price) || 0).toLocaleString()} z`;
        entry.lastActionAt = tsNow;
        entry.lastError = '';
        markAccountPendingCard(accKey, r.itemId, tsNow + MISS_COOLDOWN_MS);
        pushHistory({
          profileId: pid,
          charName: charLabel,
          type: 'buy_pending',
          cardId: r.itemId,
          cardName: r.name,
          price: Number(r.price) || 0,
          bonusText,
          message: entry.lastAction
        });
      } else if (r.action === 'no_stats_selected') {
        entry.lastAction = 'กรุณาเลือก Stat อย่างน้อย 1 อย่าง';
        entry.lastError = '';
      } else if (r.action === 'insufficient_zeny') {
        entry.lastAction = 'เงิน Zeny หลังหักเงินสำรองไม่พอซื้อการ์ด';
        entry.lastError = '';
      } else if (r.action === 'no_matching_listing') {
        entry.lastAction = `ค้น ${r.searchedCount || 0} ใบ ไม่พบการ์ด 0 ดาวที่ราคา ≤ ${(effectiveMaxPriceZeny / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
        entry.lastError = '';
      } else {
        entry.lastAction = bookStats.missingCount === 0
          ? 'สมุดการ์ดครบแล้ว!'
          : (effFilter.filterMode === 'stats' && filteredMissing.length === 0
            ? 'ไม่มีการ์ดที่ตรงเงื่อนไข Stat ซึ่งยังขาดในสมุด'
            : 'ไม่มีรายการที่พร้อมค้นหาในรอบนี้');
        entry.lastError = '';
      }

      persist();
      return { ok: true, ...r, message: entry.lastAction };
    } catch (err) {
      const errMsg = String(err && err.message || err);
      if (isConnErrorMessage(errMsg)) {
        runtimeByProfile.set(pid, Object.assign({}, runtimeByProfile.get(pid) || {}, { online: false, inGame: false, busy: false }));
        if (opts.manual) entry.lastError = errMsg;
      } else {
        entry.lastError = errMsg;
        persist();
      }
      return { ok: false, error: errMsg };
    } finally {
      profileInFlight.delete(pid);
      if (accKey) accountInFlight.delete(accKey);
    }
  }

  async function buildState() {
    const profiles = ((typeof loadProfiles === 'function' ? loadProfiles() : []) || []).filter(Boolean);
    const priceMap = getPriceMap();
    let totalCatalogCards = 0;
    let gameCatalogCards = [];
    if (typeof getGameItems === 'function') {
      try {
        const gd = await getGameItems();
        if (gd && Array.isArray(gd.cards)) {
          gameCatalogCards = gd.cards;
          totalCatalogCards = gd.cards.length;
        }
      } catch (_) {}
    }

    // Prefer live scanned collection cards for stat group counts (fallback to game_items_cache cards)
    let scannedCatalogCards = null;
    for (const p of profiles) {
      const e = store.profiles[String(p.id)];
      if (e && e.cachedBook && Array.isArray(e.cachedBook.cards) && e.cachedBook.cards.length > 0) {
        scannedCatalogCards = e.cachedBook.cards;
        break;
      }
    }
    const statGroupSource = scannedCatalogCards || gameCatalogCards;
    const eligibleStatGroupSource = store.settings.includeNightAlbum
      ? statGroupSource
      : statGroupSource.filter(c => c && c.album !== 'night');
    const statGroups = buildStatGroupsCatalog(eligibleStatGroupSource);

    const liveByPid = new Map();
    if (typeof queryProfileState === 'function') {
      await Promise.all(profiles.map(async (p) => {
        const live = await resolveLiveState(p);
        liveByPid.set(String(p.id), live);
        const prevRt = runtimeByProfile.get(String(p.id)) || {};
        runtimeByProfile.set(String(p.id), Object.assign({}, prevRt, {
          online: live.online,
          inGame: live.inGame,
          zeny: live.online ? (live.zeny || prevRt.zeny || 0) : 0,
          charName: live.charName || prevRt.charName || '',
          isJailed: live.isJailed
        }));
      }));
    }

    let enabledCount = 0;
    let onlineCount = 0;
    let totalBought = 0;
    let totalDeposited = 0;
    let totalSpent = 0;

    const profileRows = profiles.map(p => {
      const pid = String(p.id);
      const entry = getOrCreateProfileEntry(pid);
      const rt = runtimeByProfile.get(pid) || {};
      const live = liveByPid.get(pid);
      const online = live ? Boolean(live.online) : Boolean(p.debugPort && rt.online !== false);
      const inGame = live ? Boolean(live.inGame) : Boolean(online && rt.inGame !== false);
      if (entry.enabled) enabledCount++;
      if (online) onlineCount++;
      totalBought += entry.boughtCount;
      totalDeposited += entry.depositedCount;
      totalSpent += entry.totalSpent;

      const effectiveMaxMillion = entry.maxPriceMillion !== null ? entry.maxPriceMillion : store.settings.maxPriceMillion;
      const effectiveMaxPriceZeny = Math.round(effectiveMaxMillion * 1000000);
      const effFilter = resolveEffectiveFilter(store.settings, entry);
      const stats = entry.cachedBook
        ? computeBookStats(entry.cachedBook, store.settings.includeNightAlbum)
        : { registeredCount: 0, totalCards: totalCatalogCards, missingCount: totalCatalogCards, missingCards: [], earnedStats: [] };

      if (stats.totalCards > totalCatalogCards) totalCatalogCards = stats.totalCards;

      const filteredMissingCards = stats.missingCards.filter(c =>
        cardMatchesStatFilter(c, effFilter.filterMode, effFilter.selectedStats)
      );
      const bagCardIds = rt.bagCardIds || new Set();
      const preview = buildMissingPreview(
        filteredMissingCards,
        priceMap,
        effectiveMaxPriceZeny,
        bagCardIds,
        MISSING_PREVIEW_LIMIT,
        effFilter.filterMode,
        effFilter.selectedStats
      );

      return {
        profileId: pid,
        name: String(p.name || pid),
        charName: String((live && live.charName) || rt.charName || p.lastCharName || p.characterName || ''),
        account: String(p.account || ''),
        online,
        inGame,
        zeny: online ? (Number((live && live.zeny) || rt.zeny) || 0) : 0,
        enabled: Boolean(entry.enabled),
        maxPriceMillion: entry.maxPriceMillion,
        effectiveMaxPriceZeny,
        filterMode: entry.filterMode,
        selectedStats: entry.selectedStats,
        effectiveFilterMode: effFilter.filterMode,
        effectiveSelectedStats: effFilter.selectedStats,
        busy: Boolean(profileInFlight.has(pid) || rt.busy),
        registeredCount: stats.registeredCount,
        totalCards: stats.totalCards,
        missingCount: stats.missingCount,
        unfilteredMissingCount: stats.missingCount,
        filteredMissingCount: entry.cachedBook ? filteredMissingCards.length : 0,
        earnedStats: stats.earnedStats,
        missingPreview: preview.missingPreview,
        missingUnderLimitCount: preview.missingUnderLimitCount,
        missingInBagCount: preview.missingInBagCount,
        boughtCount: entry.boughtCount,
        depositedCount: entry.depositedCount,
        totalSpent: entry.totalSpent,
        lastScanAt: entry.lastScanAt,
        lastAction: entry.lastAction,
        lastActionAt: entry.lastActionAt,
        lastError: entry.lastError
      };
    });

    return {
      success: true,
      settings: sanitizeSettings(store.settings, DEFAULT_SETTINGS),
      statGroups,
      summary: {
        enabledCount,
        onlineCount,
        totalBought,
        totalDeposited,
        totalSpent,
        totalCatalogCards
      },
      profiles: profileRows,
      history: store.history.slice(0, 80)
    };
  }

  async function tick() {
    if (ticking) return;
    if (typeof isBusy === 'function' && isBusy()) return;
    ticking = true;
    try {
      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      for (const p of profiles) {
        if (!p || !p.id || !p.debugPort || p.isJailed) continue;
        const entry = store.profiles[String(p.id)];
        if (!entry || !entry.enabled) continue;
        await runOneCycleForProfile(p, { manual: false });
      }
    } finally {
      ticking = false;
    }
  }

  async function handleRoute(req, res, pathname, sendJSON) {
    if (!pathname.startsWith('/api/card-book')) return false;

    if (pathname === '/api/card-book' && req.method === 'GET') {
      sendJSON(await buildState());
      return true;
    }

    if (pathname === '/api/card-book/settings' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || typeof body !== 'object') {
        sendJSON({ success: false, error: 'Invalid JSON' }, 400);
        return true;
      }
      store.settings = sanitizeSettings(body, store.settings);
      persist();
      const state = await buildState();
      sendJSON({ success: true, settings: store.settings, state });
      return true;
    }

    if (pathname === '/api/card-book/toggle' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.profileId) {
        sendJSON({ success: false, error: 'ต้องระบุ profileId' }, 400);
        return true;
      }
      const targetId = String(body.profileId);
      const hasEnabled = body.enabled !== undefined;
      const hasMaxPrice = Object.prototype.hasOwnProperty.call(body, 'maxPriceMillion');
      const hasFilterMode = Object.prototype.hasOwnProperty.call(body, 'filterMode');
      const hasSelectedStats = Object.prototype.hasOwnProperty.call(body, 'selectedStats');
      const onlyOnline = Boolean(body.onlyOnline);

      const applyTogglePatch = (entry) => {
        if (hasEnabled) entry.enabled = Boolean(body.enabled);
        if (hasMaxPrice) {
          const raw = body.maxPriceMillion;
          entry.maxPriceMillion = (raw === null || raw === '' || Number(raw) <= 0)
            ? null
            : roundMillion(clampNumber(raw, 0.01, 500, store.settings.maxPriceMillion));
        }
        if (hasFilterMode) {
          const rawMode = body.filterMode;
          entry.filterMode = (rawMode === null || rawMode === '') ? null : sanitizeOptionalFilterMode(rawMode);
          if (entry.filterMode === null && !hasSelectedStats) {
            entry.selectedStats = null;
          }
        }
        if (hasSelectedStats) {
          entry.selectedStats = body.selectedStats === null
            ? null
            : sanitizeSelectedStats(body.selectedStats, []);
        }
      };

      if (targetId === '*') {
        const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
        const liveStatuses = new Map();
        if (onlyOnline && typeof queryProfileState === 'function') {
          await Promise.all(profiles.map(async (p) => {
            if (!p || !p.id) return;
            liveStatuses.set(String(p.id), await resolveLiveState(p));
          }));
        }
        for (const p of profiles) {
          if (!p || !p.id) continue;
          if (onlyOnline) {
            const live = liveStatuses.get(String(p.id));
            const isOn = live ? Boolean(live.online) : Boolean(p.debugPort);
            if (!isOn) continue;
          }
          applyTogglePatch(getOrCreateProfileEntry(p.id));
        }
      } else {
        applyTogglePatch(getOrCreateProfileEntry(targetId));
      }
      persist();
      sendJSON({ success: true, state: await buildState() });
      return true;
    }

    if (pathname === '/api/card-book/scan-now' && req.method === 'POST') {
      const body = (await readBody(req)) || {};
      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      let targets = [];
      const isBulk = !body.profileId;
      if (body.profileId) {
        targets = profiles.filter(p => p && String(p.id) === String(body.profileId));
      } else {
        const candidates = profiles.filter(p => p && p.debugPort);
        if (typeof queryProfileState === 'function') {
          await Promise.all(candidates.map(async (p) => {
            const live = await resolveLiveState(p);
            if (live.online) targets.push(p);
            else {
              const prevRt = runtimeByProfile.get(String(p.id)) || {};
              runtimeByProfile.set(String(p.id), Object.assign({}, prevRt, { online: false, inGame: false, busy: false, zeny: 0 }));
            }
          }));
        } else {
          targets = candidates;
        }
      }
      let scannedCount = 0;
      await Promise.all(targets.map(async (p) => {
        const r = await scanProfile(p, { bulk: isBulk });
        if (r && r.ok) scannedCount++;
      }));
      sendJSON({ success: true, scannedCount, state: await buildState() });
      return true;
    }

    if (pathname === '/api/card-book/run-once' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.profileId) {
        sendJSON({ success: false, error: 'ต้องระบุ profileId' }, 400);
        return true;
      }
      const profiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
      const target = profiles.find(p => p && String(p.id) === String(body.profileId));
      if (!target) {
        sendJSON({ success: false, error: 'ไม่พบโปรไฟล์' }, 404);
        return true;
      }
      const result = await runOneCycleForProfile(target, { manual: true });
      const ok = Boolean(result && result.ok);
      sendJSON({
        success: ok,
        result,
        error: ok ? undefined : String((result && result.error) || 'สั่งซื้อ+ยัดการ์ดไม่สำเร็จ'),
        state: await buildState()
      }, ok ? 200 : 400);
      return true;
    }

    return false;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, TICK_MS);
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
    scanProfile,
    runOneCycleForProfile
  };
}

module.exports = {
  createCardBookService,
  DEFAULT_SETTINGS,
  BOOK_STAT_GROUPS,
  STAT_LABELS_TH,
  sanitizeSettings,
  sanitizeProfileEntry,
  sanitizeFilterMode,
  sanitizeOptionalFilterMode,
  sanitizeSelectedStats,
  formatStatLabel,
  formatBonusText,
  getCardBookBonuses,
  statKeyMatchesSelector,
  getMatchedStatGroups,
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
  isJailMapName,
  BUSY_FLAGS
};
