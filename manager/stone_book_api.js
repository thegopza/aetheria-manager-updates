// manager/stone_book_api.js — Auto Stone Book Buyer & Depositor (ซื้อศิลายัดสมุดอัตโนมัติ)
//
// Features:
//   1. Reads live Stone Book (`X.collection.stoneAlbum`) from each online game client via:
//      - cached `room.onMessage('collection', ...)` snapshot (`window.__latestCollection` / `window.__latestStoneAlbum`), or
//      - cached `useSyncExternalStore` snapshot getter (`window.__pmCollectionSnapshotFn`), or
//      - briefly opening `CollectionWindow` (KeyB), reading its React Fiber hook, then closing it.
//   2. Computes missing stones across 11 families (optionally including/excluding `world3` families),
//      permanent earned stats (`perStone * regCount + (complete ? setBonus : 0) + allBonus + world3.allBonus`),
//      and eligible non-variant, unrefined, unlocked stones already sitting in bag.
//   3. Supports stat-group filtering (`filterMode: 'all' | 'stats'`, `selectedStats: string[]`) matching
//      each family's `perStone` + `setBonus` keys. FAIL-CLOSED: `'stats'` with empty `selectedStats`
//      matches ZERO stones and never deposits or buys.
//   4. Auto-deposits eligible stones already in bag FIRST (strictly enforcing `!locked`, `!variant`,
//      `!bound`, `!expiresAt`, `!(refine > 0)`, and `tierRank <= bagMaxTier`).
//   5. Searches Market using native `{ category: 'stone', stoneIds: [stoneId], maxPrice, sort: 'price_asc', page: 0 }`
//      strictly rejecting `mine`, `variant`, `bound`, `expiresAt`, active auctions, and listings whose
//      price exceeds `maxPriceZeny` or `zeny - reserveZeny`.
//   6. Executes `buy` -> `collect_all` -> snapshot diff -> `collection_register` inside ONE atomic lock window
//      (`__isStoneBookBusy`, `__planMarketBuyInFlight`, `pauseSniper`) with same-account sibling dedup guard.
//
// REST API:
//   GET  /api/stone-book
//   POST /api/stone-book/settings   { maxPriceMillion?, reserveZeny?, buyCooldownSec?, depositExistingInBag?, bagMaxTier?, includeWorld3?, filterMode?, selectedStats? }
//   POST /api/stone-book/toggle     { profileId? | profileIds?, enabled?, maxPriceMillion?, filterMode?, selectedStats?, onlyOnline? }
//   POST /api/stone-book/scan-now   { profileId?: "<id>" }
//   POST /api/stone-book/run-once   { profileId: "<id>" }

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_FILE = path.join(__dirname, 'data', 'stone_book_config.json');

const DEFAULT_SETTINGS = {
  maxPriceMillion: 0.5,
  reserveZeny: 200000,
  buyCooldownSec: 20,
  depositExistingInBag: true,
  bagMaxTier: 'common', // 'common' | 'rare' | 'any'
  includeWorld3: true,
  filterMode: 'all', // 'all' | 'stats'
  selectedStats: []
};

const VALID_BAG_MAX_TIERS = new Set(['common', 'rare', 'any']);
const TIER_RANK = Object.freeze({ common: 0, rare: 1, epic: 2, legendary: 3 });
const BAG_MAX_TIER_RANK = Object.freeze({ common: 0, rare: 1, any: 99 });

const TICK_MS = 30 * 1000;
const MISS_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_CANDIDATES_PER_TICK = 6;
const MAX_HISTORY = 200;
const MAX_SELECTED_STATS = 40;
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

// Canonical Stat Groups — MUST match card_book_api.js 100%
const BOOK_STAT_GROUPS = Object.freeze([
  {
    id: 'ATK',
    label: 'ATK',
    keys: ['MELEE_ATTACK', 'ATK', 'ATK_PERCENT', 'MELEE_DAMAGE_PERCENT', 'RANGE_DAMAGE_PERCENT', 'PHYSICAL_DAMAGE_PERCENT', 'PHYSICAL_ATTACK'],
    prefixes: []
  },
  {
    id: 'MATK',
    label: 'MATK',
    keys: ['MAGIC_ATTACK', 'MATK', 'MATK_PERCENT', 'MAGIC_DAMAGE_PERCENT'],
    prefixes: []
  },
  {
    id: 'CRI',
    label: 'CRIT',
    keys: ['CRI', 'CRIT', 'CRIT_RATE', 'CRIT_DAMAGE', 'CRIT_DAMAGE_PERCENT'],
    prefixes: []
  },
  {
    id: 'HP',
    label: 'Max HP',
    keys: ['MAXHP', 'MAX_HP', 'HP', 'MAXHP_PERCENT', 'HP_PERCENT'],
    prefixes: []
  },
  {
    id: 'SP',
    label: 'Max SP',
    keys: ['MAXSP', 'MAX_SP', 'SP', 'MAXSP_PERCENT', 'SP_PERCENT'],
    prefixes: []
  },
  {
    id: 'DEF',
    label: 'DEF',
    keys: ['MELEE_DEFENSE', 'DEF', 'DEF_PERCENT'],
    prefixes: []
  },
  {
    id: 'MDEF',
    label: 'MDEF',
    keys: ['MAGIC_DEFENSE', 'MDEF', 'MDEF_PERCENT'],
    prefixes: []
  },
  {
    id: 'HIT',
    label: 'HIT',
    keys: ['HIT', 'ACCURACY'],
    prefixes: []
  },
  {
    id: 'FLEE',
    label: 'FLEE',
    keys: ['FLEE', 'DODGE'],
    prefixes: []
  },
  {
    id: 'ASPD',
    label: 'ASPD',
    keys: ['ATK_SPEED_PERCENT', 'ASPD', 'ATTACK_SPEED'],
    prefixes: []
  },
  { id: 'STR', label: 'STR', keys: ['STR'], prefixes: [] },
  { id: 'AGI', label: 'AGI', keys: ['AGI'], prefixes: [] },
  { id: 'VIT', label: 'VIT', keys: ['VIT'], prefixes: [] },
  { id: 'INT', label: 'INT', keys: ['INT'], prefixes: [] },
  { id: 'DEX', label: 'DEX', keys: ['DEX'], prefixes: [] },
  { id: 'LUK', label: 'LUK', keys: ['LUK'], prefixes: [] },
  {
    id: 'DMG_RED',
    label: 'ลดดาเมจ/บล็อก',
    keys: ['DAMAGE_REDUCTION', 'BLOCK_CHANCE', 'FREEZE_RESIST'],
    prefixes: ['RESIST_ELEMENT_', 'RESIST_RACE_', 'RESIST_SIZE_']
  },
  {
    id: 'VS_BOSS',
    label: 'ตีบอส/ขนาด',
    keys: ['VS_BOSS', 'VS_SIZE_ALL'],
    prefixes: ['VS_RACE_', 'VS_ELEMENT_']
  },
  {
    id: 'HEAL',
    label: 'ฮีล/ยา %',
    keys: ['HEAL_POWER', 'POTION_HEAL_PERCENT'],
    prefixes: []
  }
]);

const STAT_GROUP_BY_ID = new Map(BOOK_STAT_GROUPS.map(g => [g.id, g]));

// Game Thai label dictionary (hc keys from live bundle #145)
const STAT_THAI_LABELS = Object.freeze({
  MAXHP: 'Max HP',
  MAX_HP: 'Max HP',
  MAXHP_PERCENT: 'Max HP %',
  HP_PERCENT: 'Max HP %',
  MAXSP: 'Max SP',
  MAX_SP: 'Max SP',
  MAXSP_PERCENT: 'Max SP %',
  SP_PERCENT: 'Max SP %',
  MELEE_ATTACK: 'ATK',
  ATK: 'ATK',
  PHYSICAL_ATTACK: 'ATK',
  ATK_PERCENT: 'ATK %',
  MAGIC_ATTACK: 'MATK',
  MATK: 'MATK',
  MATK_PERCENT: 'MATK %',
  MELEE_DEFENSE: 'DEF',
  DEF: 'DEF',
  DEF_PERCENT: 'DEF %',
  MAGIC_DEFENSE: 'MDEF',
  MDEF: 'MDEF',
  MDEF_PERCENT: 'MDEF %',
  FLEE: 'FLEE',
  DODGE: 'FLEE',
  HIT: 'HIT',
  ACCURACY: 'HIT',
  CRI: 'CRIT',
  CRIT: 'CRIT',
  CRIT_RATE: 'CRIT',
  CRIT_DAMAGE: 'CRIT DMG',
  CRIT_DAMAGE_PERCENT: 'CRIT DMG %',
  ATK_SPEED_PERCENT: 'ASPD %',
  ASPD: 'ASPD',
  ATTACK_SPEED: 'ASPD',
  STR: 'STR',
  AGI: 'AGI',
  VIT: 'VIT',
  INT: 'INT',
  DEX: 'DEX',
  LUK: 'LUK',
  MELEE_DAMAGE_PERCENT: 'ดาเมจประชิด %',
  RANGE_DAMAGE_PERCENT: 'ดาเมจระยะไกล %',
  PHYSICAL_DAMAGE_PERCENT: 'ดาเมจกายภาพ %',
  MAGIC_DAMAGE_PERCENT: 'ดาเมจเวท %',
  VS_BOSS: 'ดาเมจใส่บอส/MVP %',
  VS_SIZE_ALL: 'ดาเมจใส่ทุกขนาด %',
  DAMAGE_REDUCTION: 'ลดดาเมจที่ได้รับ %',
  BLOCK_CHANCE: 'โอกาสบล็อก %',
  POTION_HEAL_PERCENT: 'ยาฟื้น HP/SP แรงขึ้น %',
  HEAL_POWER: 'พลังฮีล %',
  FREEZE_RESIST: 'ต้านแช่แข็ง %'
});

const EMPTY_STAT_FILTER_MSG = 'กรุณาเลือก Stat อย่างน้อย 1 อย่าง';

// ---------------------------------------------------------------- pure helpers (exported for tests)

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function roundMillion(val) {
  return Math.round(Number(val) * 1000) / 1000;
}

function sanitizeFilterMode(raw, fallback = 'all') {
  if (raw === 'stats' || raw === 'all') return raw;
  return fallback === 'stats' ? 'stats' : 'all';
}

function sanitizeSelectedStats(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const key = String(item || '').trim().toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_SELECTED_STATS) break;
  }
  return out;
}

function sanitizeBagMaxTier(raw, fallback = 'common') {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'all') return 'any';
  if (VALID_BAG_MAX_TIERS.has(val)) return val;
  return VALID_BAG_MAX_TIERS.has(fallback) ? fallback : 'common';
}

function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = base && typeof base === 'object' ? base : DEFAULT_SETTINGS;
  const maxPriceMillion = roundMillion(
    clampNumber(src.maxPriceMillion, 0.001, 500, clampNumber(fb.maxPriceMillion, 0.001, 500, DEFAULT_SETTINGS.maxPriceMillion))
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
  const bagMaxTier = src.bagMaxTier !== undefined
    ? sanitizeBagMaxTier(src.bagMaxTier, fb.bagMaxTier || DEFAULT_SETTINGS.bagMaxTier)
    : sanitizeBagMaxTier(fb.bagMaxTier, DEFAULT_SETTINGS.bagMaxTier);
  const includeWorld3 = src.includeWorld3 !== undefined
    ? Boolean(src.includeWorld3)
    : (fb.includeWorld3 !== undefined ? Boolean(fb.includeWorld3) : DEFAULT_SETTINGS.includeWorld3);
  const filterMode = src.filterMode !== undefined
    ? sanitizeFilterMode(src.filterMode, fb.filterMode || DEFAULT_SETTINGS.filterMode)
    : sanitizeFilterMode(fb.filterMode, DEFAULT_SETTINGS.filterMode);
  const selectedStats = src.selectedStats !== undefined
    ? sanitizeSelectedStats(src.selectedStats)
    : sanitizeSelectedStats(fb.selectedStats);

  return {
    maxPriceMillion,
    maxPriceZeny: Math.round(maxPriceMillion * 1000000),
    reserveZeny,
    buyCooldownSec,
    depositExistingInBag,
    bagMaxTier,
    includeWorld3,
    filterMode,
    selectedStats
  };
}

function isValidStoneAlbum(sa) {
  return Boolean(sa && typeof sa === 'object' && Array.isArray(sa.families));
}

function sanitizeStoneAlbum(raw) {
  if (!isValidStoneAlbum(raw)) return null;
  const families = raw.families
    .filter(f => f && typeof f === 'object' && f.id)
    .map(f => {
      const out = {
        id: String(f.id),
        thai: String(f.thai || f.name || f.id),
        perStone: Array.isArray(f.perStone) ? f.perStone.filter(b => b && b.stat && Number.isFinite(Number(b.value))).map(b => ({ stat: String(b.stat).trim(), value: Number(b.value) })) : [],
        setBonus: Array.isArray(f.setBonus) ? f.setBonus.filter(b => b && b.stat && Number.isFinite(Number(b.value))).map(b => ({ stat: String(b.stat).trim(), value: Number(b.value) })) : [],
        complete: Boolean(f.complete),
        stones: Array.isArray(f.stones)
          ? f.stones.filter(s => s && s.id).map(s => ({
            id: String(s.id),
            name: String(s.name || s.id),
            thai: String(s.thai || s.name || s.id),
            registered: Boolean(s.registered)
          }))
          : []
      };
      if (f.world3) out.world3 = Boolean(f.world3);
      return out;
    });
  const album = {
    families,
    allComplete: Boolean(raw.allComplete),
    allBonus: Array.isArray(raw.allBonus)
      ? raw.allBonus.filter(b => b && b.stat && Number.isFinite(Number(b.value))).map(b => ({ stat: String(b.stat).trim(), value: Number(b.value) }))
      : []
  };
  if (raw.world3 && typeof raw.world3 === 'object') {
    album.world3 = {
      allComplete: Boolean(raw.world3.allComplete),
      allBonus: Array.isArray(raw.world3.allBonus)
        ? raw.world3.allBonus.filter(b => b && b.stat && Number.isFinite(Number(b.value))).map(b => ({ stat: String(b.stat).trim(), value: Number(b.value) }))
        : []
    };
  }
  return album;
}

function sanitizeProfileEntry(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  let maxPriceMillion = null;
  if (r.maxPriceMillion !== null && r.maxPriceMillion !== undefined && r.maxPriceMillion !== '') {
    const n = Number(r.maxPriceMillion);
    if (Number.isFinite(n) && n > 0) {
      maxPriceMillion = roundMillion(clampNumber(n, 0.001, 500, DEFAULT_SETTINGS.maxPriceMillion));
    }
  }
  let filterMode = null;
  if (r.filterMode === 'all' || r.filterMode === 'stats') {
    filterMode = r.filterMode;
  }
  let selectedStats = null;
  if (Array.isArray(r.selectedStats)) {
    selectedStats = sanitizeSelectedStats(r.selectedStats);
  }
  const missCooldowns = {};
  if (r.missCooldowns && typeof r.missCooldowns === 'object') {
    for (const [k, v] of Object.entries(r.missCooldowns)) {
      const ts = Number(v);
      if (Number.isFinite(ts) && ts > 0) missCooldowns[String(k)] = ts;
    }
  }
  const cachedBook = sanitizeStoneAlbum(r.cachedBook);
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

function resolveEffectiveFilter(entry, settings) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const s = settings && typeof settings === 'object' ? settings : DEFAULT_SETTINGS;
  if (e.filterMode === 'all') {
    return { filterMode: 'all', selectedStats: [] };
  }
  if (e.filterMode === 'stats') {
    return {
      filterMode: 'stats',
      selectedStats: Array.isArray(e.selectedStats)
        ? sanitizeSelectedStats(e.selectedStats)
        : sanitizeSelectedStats(s.selectedStats)
    };
  }
  const globalMode = sanitizeFilterMode(s.filterMode, 'all');
  return {
    filterMode: globalMode,
    selectedStats: globalMode === 'stats' ? sanitizeSelectedStats(s.selectedStats) : []
  };
}

function getStatLabel(statKey) {
  const key = String(statKey || '').trim().toUpperCase();
  if (!key) return '';
  if (STAT_THAI_LABELS[key]) return STAT_THAI_LABELS[key];
  if (key.startsWith('VS_ELEMENT_')) return `ดาเมจใส่ธาตุ ${key.slice('VS_ELEMENT_'.length)} %`;
  if (key.startsWith('VS_RACE_')) return `ดาเมจใส่เผ่า ${key.slice('VS_RACE_'.length)} %`;
  if (key.startsWith('VS_SIZE_')) return `ดาเมจใส่ขนาด ${key.slice('VS_SIZE_'.length)} %`;
  if (key.startsWith('RESIST_ELEMENT_')) return `ลดดาเมจจากธาตุ ${key.slice('RESIST_ELEMENT_'.length)} %`;
  if (key.startsWith('RESIST_RACE_')) return `ลดดาเมจจากเผ่า ${key.slice('RESIST_RACE_'.length)} %`;
  if (key.startsWith('RESIST_SIZE_')) return `ลดดาเมจจากขนาด ${key.slice('RESIST_SIZE_'.length)} %`;
  if (key.startsWith('ELEMENT_DAMAGE_')) return `ดาเมจธาตุ ${key.slice('ELEMENT_DAMAGE_'.length)} %`;
  return String(statKey).trim();
}

function formatBonusText(bonusArr) {
  if (!Array.isArray(bonusArr) || bonusArr.length === 0) return '';
  return bonusArr
    .filter(b => b && b.stat && Number.isFinite(Number(b.value)))
    .map(b => {
      const v = Number(b.value);
      const label = getStatLabel(b.stat);
      return `${label} ${v >= 0 ? '+' : ''}${Math.round(v * 100) / 100}`;
    })
    .join(', ');
}

function getStatKeyGroups(statKey) {
  const up = String(statKey || '').trim().toUpperCase();
  if (!up) return [];
  const out = [];
  for (const g of BOOK_STAT_GROUPS) {
    if (g.keys.includes(up) || (g.prefixes && g.prefixes.some(p => up.startsWith(p)))) {
      out.push(g.id);
    }
  }
  return out;
}

function getMatchedStatGroups(bonusArr) {
  if (!Array.isArray(bonusArr) || bonusArr.length === 0) return [];
  const out = new Set();
  for (const b of bonusArr) {
    if (!b || !b.stat) continue;
    for (const gid of getStatKeyGroups(b.stat)) out.add(gid);
  }
  return Array.from(out);
}

function combineFamilyBonuses(family) {
  const out = [];
  if (family && Array.isArray(family.perStone)) out.push(...family.perStone);
  if (family && Array.isArray(family.setBonus)) out.push(...family.setBonus);
  return out;
}

function statKeyMatchesSelector(statKey, selectorUpper) {
  const up = String(statKey || '').trim().toUpperCase();
  const sel = String(selectorUpper || '').trim().toUpperCase();
  if (!up || !sel) return false;
  if (up === sel) return true;
  const g = STAT_GROUP_BY_ID.get(sel);
  if (!g) return false;
  if (g.keys.includes(up)) return true;
  if (g.prefixes && g.prefixes.some(p => up.startsWith(p))) return true;
  return false;
}

function stoneMatchesStatFilter(bonusArrOrFamily, filterMode = 'all', selectedStats = []) {
  if (filterMode !== 'stats') return true;
  const sels = sanitizeSelectedStats(selectedStats);
  if (sels.length === 0) return false; // FAIL-CLOSED
  const bonuses = Array.isArray(bonusArrOrFamily)
    ? bonusArrOrFamily
    : combineFamilyBonuses(bonusArrOrFamily);
  if (!bonuses.length) return false;
  for (const b of bonuses) {
    if (!b || !b.stat) continue;
    for (const sel of sels) {
      if (statKeyMatchesSelector(b.stat, sel)) return true;
    }
  }
  return false;
}

function getStoneTierRank(tier, forBagMax = false) {
  const key = String(tier || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(TIER_RANK, key)) return TIER_RANK[key];
  return forBagMax ? 99 : 99;
}

function computeStoneBookStats(stoneAlbum, includeWorld3 = true, filterMode = 'all', selectedStats = []) {
  const sa = sanitizeStoneAlbum(stoneAlbum);
  const effectiveMode = sanitizeFilterMode(filterMode, 'all');
  const effectiveStats = effectiveMode === 'stats' ? sanitizeSelectedStats(selectedStats) : [];

  if (!sa) {
    return {
      registeredCount: 0,
      totalStones: 0,
      missingCount: 0,
      filteredMissingCount: 0,
      completeFamilies: 0,
      totalFamilies: 0,
      missingStones: [],
      filteredMissingStones: [],
      registeredSet: new Set(),
      earnedStats: [],
      bonusSummary: [],
      familiesSummary: []
    };
  }

  const statTotals = new Map();
  const addBonusList = (list, mult = 1) => {
    if (!Array.isArray(list) || mult === 0) return;
    for (const b of list) {
      if (!b || !b.stat) continue;
      const val = Number(b.value) * mult;
      if (!Number.isFinite(val) || val === 0) continue;
      const key = String(b.stat).trim();
      statTotals.set(key, (statTotals.get(key) || 0) + val);
    }
  };

  // Sum ALL permanent account bonuses (including world3 if unlocked)
  for (const f of sa.families) {
    const regCount = f.stones.filter(s => s.registered).length;
    if (regCount > 0) addBonusList(f.perStone, regCount);
    if (f.complete) addBonusList(f.setBonus, 1);
  }
  if (sa.allComplete) addBonusList(sa.allBonus, 1);
  if (sa.world3 && sa.world3.allComplete) addBonusList(sa.world3.allBonus, 1);

  const earnedStats = Array.from(statTotals.entries())
    .map(([stat, value]) => ({
      stat,
      label: getStatLabel(stat),
      value: Math.round(value * 100) / 100
    }))
    .sort((a, b) => a.stat.localeCompare(b.stat));

  const eligibleFamilies = includeWorld3 ? sa.families : sa.families.filter(f => !f.world3);
  const registeredSet = new Set();
  const missingStones = [];
  const filteredMissingStones = [];
  const familiesSummary = [];
  let registeredCount = 0;
  let totalStones = 0;
  let completeFamilies = 0;

  for (const f of eligibleFamilies) {
    const combinedBonuses = combineFamilyBonuses(f);
    const matchedGroups = getMatchedStatGroups(combinedBonuses);
    const matchesFilter = stoneMatchesStatFilter(combinedBonuses, effectiveMode, effectiveStats);
    let famReg = 0;
    for (const s of f.stones) {
      totalStones++;
      if (s.registered) {
        famReg++;
        registeredCount++;
        registeredSet.add(s.id);
      } else {
        const row = {
          id: s.id,
          name: s.name,
          thai: s.thai,
          familyId: f.id,
          familyThai: f.thai,
          world3: Boolean(f.world3),
          perStone: f.perStone,
          setBonus: f.setBonus,
          bonusText: formatBonusText(f.perStone),
          setBonusText: formatBonusText(f.setBonus),
          matchedGroups,
          matchesFilter
        };
        missingStones.push(row);
        if (matchesFilter) filteredMissingStones.push(row);
      }
    }
    const isComplete = Boolean(f.complete || (f.stones.length > 0 && famReg === f.stones.length));
    if (isComplete) completeFamilies++;
    familiesSummary.push({
      id: f.id,
      thai: f.thai,
      world3: Boolean(f.world3),
      registeredCount: famReg,
      totalCount: f.stones.length,
      complete: isComplete,
      perStone: f.perStone,
      setBonus: f.setBonus,
      perStoneText: formatBonusText(f.perStone),
      setBonusText: formatBonusText(f.setBonus),
      matchedGroups,
      matchesFilter
    });
  }

  return {
    registeredCount,
    totalStones,
    missingCount: missingStones.length,
    filteredMissingCount: filteredMissingStones.length,
    completeFamilies,
    totalFamilies: eligibleFamilies.length,
    missingStones,
    filteredMissingStones,
    registeredSet,
    earnedStats,
    bonusSummary: earnedStats,
    familiesSummary
  };
}

function buildStatCatalog(stoneAlbums = []) {
  const groupStoneCount = new Map(BOOK_STAT_GROUPS.map(g => [g.id, 0]));
  const groupFamilies = new Map(BOOK_STAT_GROUPS.map(g => [g.id, new Set()]));
  const rawStats = new Map(); // UPPER -> { key, label, group, count }

  // Merge families by id across all scanned profiles so counts aren't inflated by N profiles
  const uniqueFamilies = new Map();
  for (const sa of stoneAlbums) {
    const clean = sanitizeStoneAlbum(sa);
    if (!clean) continue;
    for (const f of clean.families) {
      if (!uniqueFamilies.has(f.id)) uniqueFamilies.set(f.id, f);
    }
  }

  for (const f of uniqueFamilies.values()) {
    const stoneCount = Array.isArray(f.stones) ? f.stones.length : 0;
    const bonuses = combineFamilyBonuses(f);
    const seenGroupsInFam = new Set();
    const seenKeysInFam = new Set();
    for (const b of bonuses) {
      if (!b || !b.stat) continue;
      const up = String(b.stat).trim().toUpperCase();
      if (!up) continue;
      if (!seenKeysInFam.has(up)) {
        seenKeysInFam.add(up);
        const groups = getStatKeyGroups(up);
        const existing = rawStats.get(up) || { key: up, label: getStatLabel(up), group: groups[0] || null, count: 0 };
        existing.count += stoneCount;
        rawStats.set(up, existing);
      }
      for (const gid of getStatKeyGroups(up)) {
        if (!seenGroupsInFam.has(gid)) {
          seenGroupsInFam.add(gid);
          groupStoneCount.set(gid, (groupStoneCount.get(gid) || 0) + stoneCount);
          groupFamilies.get(gid).add(f.id);
        }
      }
    }
  }

  const statGroups = BOOK_STAT_GROUPS.map(g => ({
    id: g.id,
    label: g.label,
    count: groupStoneCount.get(g.id) || 0,
    families: Array.from(groupFamilies.get(g.id) || [])
  }));

  const discoveredStats = Array.from(rawStats.values())
    .sort((a, b) => (b.count - a.count) || a.key.localeCompare(b.key));

  return { statGroups, discoveredStats };
}

function findBagEligibleStoneSlots(bagItems, missingStones, bagMaxTier = 'common') {
  const items = Array.isArray(bagItems) ? bagItems : [];
  const missingList = Array.isArray(missingStones) ? missingStones : [];
  const missingById = new Map();
  for (const s of missingList) {
    if (s && s.id) missingById.set(String(s.id), s);
  }
  const maxRank = BAG_MAX_TIER_RANK[sanitizeBagMaxTier(bagMaxTier, 'common')];
  const bestByStoneId = new Map();

  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const stone = it.stone;
    if (!stone || typeof stone !== 'object' || !stone.id) continue;
    const sid = String(stone.id);
    if (!missingById.has(sid)) continue;
    const qty = Number(it.qty ?? 1);
    if (!(qty > 0)) continue;
    if (it.locked) continue;
    if (stone.variant) continue; // Variant stones (แปรผัน) CANNOT be registered
    if (it.bound) continue; // Starter/bound stones CANNOT be registered
    if (it.expiresAt) continue; // Temporary 1-day [Event] stones CANNOT be registered
    if (Number(stone.refine) > 0) continue; // NEVER consume refined +1..+5 stones
    const tierRank = getStoneTierRank(stone.tier, true);
    if (tierRank > maxRank) continue;
    const slot = Number(it.slot);
    if (!Number.isFinite(slot) || slot < 0) continue;
    const corrupted = Boolean(stone.corrupted);

    const cand = {
      slot,
      stoneId: sid,
      itemId: Number(it.itemId ?? it.id) || 0,
      tier: String(stone.tier || '').toLowerCase(),
      tierRank,
      corrupted,
      refine: Number(stone.refine) || 0,
      qty,
      stone: missingById.get(sid)
    };
    const prev = bestByStoneId.get(sid);
    if (
      !prev ||
      cand.tierRank < prev.tierRank ||
      (cand.tierRank === prev.tierRank && Number(cand.corrupted) < Number(prev.corrupted)) ||
      (cand.tierRank === prev.tierRank && Number(cand.corrupted) === Number(prev.corrupted) && cand.slot < prev.slot)
    ) {
      bestByStoneId.set(sid, cand);
    }
  }

  return Array.from(bestByStoneId.values());
}

function pickBestStoneListing(listings, targetStoneId, maxPriceZeny, spendable, serverNow = Date.now()) {
  const arr = Array.isArray(listings) ? listings : [];
  const tid = String(targetStoneId || '').trim();
  const maxP = Number(maxPriceZeny) || 0;
  const budget = Number(spendable);
  const nowMs = Number(serverNow) || Date.now();
  if (!tid || maxP <= 0 || !Number.isFinite(budget) || budget <= 0) return null;

  const eligible = arr.filter(l => {
    if (!l || typeof l !== 'object') return false;
    if (l.mine) return false;
    const item = l.item;
    if (!item || typeof item !== 'object') return false;
    const stone = item.stone;
    if (!stone || typeof stone !== 'object') return false;
    if (String(stone.id || '') !== tid) return false;
    if (stone.variant) return false; // Variant stones CANNOT be registered
    if (item.bound) return false;
    if (item.expiresAt) return false;
    if (l.auctionEndsAt && Number(l.auctionEndsAt) > nowMs) return false;
    const price = Number(l.price) || 0;
    if (price <= 0) return false;
    if (price > maxP) return false;
    if (price > budget) return false;
    return true;
  });

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const dp = (Number(a.price) || 0) - (Number(b.price) || 0);
    if (dp !== 0) return dp;
    const dt = getStoneTierRank(a.item?.stone?.tier) - getStoneTierRank(b.item?.stone?.tier);
    if (dt !== 0) return dt;
    const dc = Number(Boolean(a.item?.stone?.corrupted)) - Number(Boolean(b.item?.stone?.corrupted));
    if (dc !== 0) return dc;
    const dr = (Number(a.item?.stone?.refine) || 0) - (Number(b.item?.stone?.refine) || 0);
    if (dr !== 0) return dr;
    return (Number(a.listingId) || 0) - (Number(b.listingId) || 0);
  });

  return eligible[0];
}

function selectCandidateStones(missingStones, missCooldowns, now, maxCount = MAX_CANDIDATES_PER_TICK, bagStoneIds = new Set()) {
  const list = Array.isArray(missingStones) ? missingStones : [];
  const cooldowns = (missCooldowns && typeof missCooldowns === 'object') ? missCooldowns : {};
  const nowMs = Number(now) || Date.now();
  const bagSet = bagStoneIds instanceof Set ? bagStoneIds : new Set();

  const candidates = [];
  for (const s of list) {
    if (!s || !s.id) continue;
    const sid = String(s.id);
    if (bagSet.has(sid)) continue; // Already in bag — deposit step handles it for free
    const cdUntil = Number(cooldowns[sid]) || 0;
    if (cdUntil > nowMs) continue;
    candidates.push(s);
  }

  // Prefer non-world3 or smaller families closer to completion first, then id
  candidates.sort((a, b) => {
    if (Boolean(a.world3) !== Boolean(b.world3)) return a.world3 ? 1 : -1;
    const aCd = Number(cooldowns[a.id]) || 0;
    const bCd = Number(cooldowns[b.id]) || 0;
    if (aCd !== bCd) return aCd - bCd;
    return String(a.id).localeCompare(String(b.id));
  });

  return candidates.slice(0, Math.max(0, Number(maxCount) || 0));
}

function buildMissingPreview(missingStones, bagStoneIds = new Set(), missCooldowns = {}, now = Date.now(), limit = MISSING_PREVIEW_LIMIT) {
  const list = Array.isArray(missingStones) ? missingStones : [];
  const bagSet = bagStoneIds instanceof Set ? bagStoneIds : new Set();
  const cooldowns = (missCooldowns && typeof missCooldowns === 'object') ? missCooldowns : {};
  const nowMs = Number(now) || Date.now();

  let bagReadyCount = 0;
  const rows = list.map(s => {
    const sid = String(s.id);
    const inBag = bagSet.has(sid);
    const cdUntil = Number(cooldowns[sid]) || 0;
    const onCooldown = cdUntil > nowMs;
    if (inBag) bagReadyCount++;
    return {
      id: sid,
      name: String(s.name || sid),
      thai: String(s.thai || s.name || sid),
      familyId: String(s.familyId || ''),
      familyThai: String(s.familyThai || ''),
      world3: Boolean(s.world3),
      perStone: Array.isArray(s.perStone) ? s.perStone : [],
      setBonus: Array.isArray(s.setBonus) ? s.setBonus : [],
      bonusText: String(s.bonusText || formatBonusText(s.perStone)),
      matchedGroups: Array.isArray(s.matchedGroups) ? s.matchedGroups : [],
      inBag,
      onCooldown,
      cooldownUntil: onCooldown ? cdUntil : 0
    };
  });

  rows.sort((a, b) => {
    if (a.inBag !== b.inBag) return a.inBag ? -1 : 1;
    if (a.onCooldown !== b.onCooldown) return a.onCooldown ? 1 : -1;
    if (a.familyId !== b.familyId) return a.familyId.localeCompare(b.familyId);
    return a.name.localeCompare(b.name);
  });

  return {
    missingPreview: rows.slice(0, limit),
    bagReadyCount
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

const IN_PAGE_COLLECTION_HELPERS = `
  const isValidStoneAlbum = v => Boolean(v && typeof v === 'object' && Array.isArray(v.families));
  const isValidColWithStones = v => Boolean(v && typeof v === 'object' && isValidStoneAlbum(v.stoneAlbum));
  const isValidFullCol = v => Boolean(v && typeof v === 'object' && Array.isArray(v.registered) && Array.isArray(v.cards));
  const getRoom = () => (typeof window.getGameRoom === 'function') ? window.getGameRoom() : window.__gameRoom;
  const attachStoneBookHook = (room) => {
    if (!room || typeof room.onMessage !== 'function' || room.__pmStoneBookHooked) return;
    room.__pmStoneBookHooked = true;
    try {
      room.onMessage('collection', d => {
        if (isValidColWithStones(d)) {
          window.__latestStoneAlbum = d.stoneAlbum;
          window.__latestStoneAlbumAt = Date.now();
          if (isValidFullCol(d)) {
            window.__latestCollection = d;
            window.__latestCollectionAt = Date.now();
          }
        } else if (isValidFullCol(d)) {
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
              if (isValidColWithStones(snap)) {
                window.__pmCollectionSnapshotFn = q.getSnapshot;
                found = snap;
                break;
              }
            }
          } catch (_) {}
        }
        const mv = s.memoizedState;
        if (mv && typeof mv === 'object') {
          if (isValidColWithStones(mv.value)) { found = mv.value; break; }
          if (isValidColWithStones(mv)) { found = mv; break; }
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
  const readLiveStoneAlbum = async (allowOpenWindow = true) => {
    const room = getRoom();
    if (room) attachStoneBookHook(room);
    if (typeof window.__pmCollectionSnapshotFn === 'function') {
      try {
        const snap = window.__pmCollectionSnapshotFn();
        if (isValidColWithStones(snap)) {
          window.__latestStoneAlbum = snap.stoneAlbum;
          window.__latestStoneAlbumAt = Date.now();
          if (isValidFullCol(snap)) window.__latestCollection = snap;
          return snap.stoneAlbum;
        }
      } catch (_) {}
    }
    if (isValidColWithStones(window.__latestCollection)) {
      window.__latestStoneAlbum = window.__latestCollection.stoneAlbum;
      return window.__latestCollection.stoneAlbum;
    }
    if (isValidStoneAlbum(window.__latestStoneAlbum)) return window.__latestStoneAlbum;

    const alreadyOpen = Boolean(document.querySelector('.collection-window'));
    if (alreadyOpen) {
      const colOpen = scanCollectionWindowFiber();
      if (isValidColWithStones(colOpen)) {
        window.__latestStoneAlbum = colOpen.stoneAlbum;
        if (isValidFullCol(colOpen)) window.__latestCollection = colOpen;
        return colOpen.stoneAlbum;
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
      if (isValidColWithStones(col)) {
        window.__latestStoneAlbum = col.stoneAlbum;
        window.__latestStoneAlbumAt = Date.now();
        if (isValidFullCol(col)) window.__latestCollection = col;
        return col.stoneAlbum;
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
    if (isValidColWithStones(window.__latestCollection)) return window.__latestCollection.stoneAlbum;
    return isValidStoneAlbum(window.__latestStoneAlbum) ? window.__latestStoneAlbum : null;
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
  const isStoneRegisteredInAlbum = (sa, stoneId) => {
    if (!isValidStoneAlbum(sa)) return false;
    const tid = String(stoneId || '');
    for (const f of sa.families) {
      if (!f || !Array.isArray(f.stones)) continue;
      for (const s of f.stones) {
        if (s && String(s.id) === tid && Boolean(s.registered)) return true;
      }
    }
    return false;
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
    const stoneAlbum = await readLiveStoneAlbum(allowOpen);
    const info = readCharAndZeny();
    const rawBag = readBagItems();
    const bagItems = rawBag
      .filter(it => it && it.stone && typeof it.stone === 'object' && it.stone.id)
      .map(it => ({
        slot: Number(it.slot),
        itemId: Number(it.itemId ?? it.id) || 0,
        qty: Number(it.qty ?? 1) || 1,
        locked: Boolean(it.locked),
        bound: Boolean(it.bound),
        expiresAt: it.expiresAt || null,
        stone: {
          id: String(it.stone.id),
          name: String(it.stone.name || ''),
          tier: String(it.stone.tier || '').toLowerCase(),
          refine: Number(it.stone.refine) || 0,
          variant: Boolean(it.stone.variant),
          corrupted: Boolean(it.stone.corrupted)
        }
      }));
    return {
      ok: Boolean(stoneAlbum),
      reason: stoneAlbum ? null : (allowOpen ? 'stone-album-unavailable' : 'busy-skip-open'),
      charName: info.charName,
      zeny: info.zeny,
      inGame: info.inGame,
      busy: activeBusy,
      stoneAlbum: stoneAlbum || null,
      bagItems
    };
  })()`;
}

function buildDepositAndBuyCode({
  depositExistingInBag = true,
  bagMaxTier = 'common',
  includeWorld3 = true,
  filterMode = 'all',
  allowedStoneIds = null,
  candidates = [],
  skipStoneIds = [],
  maxPriceZeny = 500000,
  reserveZeny = 200000
}) {
  const safeBagMaxTier = sanitizeBagMaxTier(bagMaxTier, 'common');
  const safeMaxRank = BAG_MAX_TIER_RANK[safeBagMaxTier];
  const hasExplicitAllow = Array.isArray(allowedStoneIds);
  const allowList = hasExplicitAllow ? allowedStoneIds.map(String).filter(Boolean) : null;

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

    // Acquire atomic locks across Stone Book, Card Book, Plan Market buys, Sniper, and bot_auto_update
    window.__isStoneBookBusy = true;
    window.__planMarketBuyInFlight = true;
    const cfg = window.__marketFilterConfig || (window.__marketFilterConfig = {});
    const sharedPause = typeof window.pauseSniper === 'function';
    const savedSniper = { autoBuy: cfg.autoBuy, sniperAlert: cfg.sniperAlert };
    if (sharedPause) window.pauseSniper();
    else { cfg.autoBuy = false; cfg.sniperAlert = false; }

    const TIER_RANK = ${JSON.stringify(TIER_RANK)};
    const getTierRank = (tier) => {
      const k = String(tier || '').trim().toLowerCase();
      return Object.prototype.hasOwnProperty.call(TIER_RANK, k) ? TIER_RANK[k] : 99;
    };
    const isRegistrableStoneItem = (it, targetStoneId, maxTierRank) => {
      if (!it || typeof it !== 'object' || !it.stone || typeof it.stone !== 'object') return false;
      if (String(it.stone.id || '') !== String(targetStoneId)) return false;
      if (Number(it.qty ?? 1) <= 0) return false;
      if (it.locked) return false;
      if (it.stone.variant) return false;
      if (it.bound) return false;
      if (it.expiresAt) return false;
      if (maxTierRank !== null) {
        if (Number(it.stone.refine) > 0) return false;
        if (getTierRank(it.stone.tier) > maxTierRank) return false;
      }
      return Number.isFinite(Number(it.slot)) && Number(it.slot) >= 0;
    };
    const slotSig = (it) => {
      if (!it || typeof it !== 'object') return '';
      const st = it.stone || {};
      return [
        it.uid || it.instanceId || '',
        it.itemId ?? it.id ?? '',
        st.id || '',
        String(st.tier || '').toLowerCase(),
        Number(st.refine) || 0,
        st.corrupted ? 1 : 0,
        st.variant ? 1 : 0,
        Number(it.qty ?? 1) || 0
      ].join('|');
    };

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

    const waitRegisterConfirm = async (stoneId, slot, ms = 2800) => {
      const start = Date.now();
      let gotAlbum = null;
      let unsub;
      try {
        try {
          unsub = room.onMessage('collection', msg => {
            if (isValidColWithStones(msg)) {
              window.__latestStoneAlbum = msg.stoneAlbum;
              window.__latestStoneAlbumAt = Date.now();
              if (isValidFullCol(msg)) window.__latestCollection = msg;
              if (isStoneRegisteredInAlbum(msg.stoneAlbum, stoneId)) {
                gotAlbum = msg.stoneAlbum;
              }
            }
          });
        } catch (_) {}
        try {
          room.send('collection_register', { slot: Number(slot) });
        } catch (_) {
          return { verified: false, stoneAlbum: null };
        }
        while (Date.now() - start < ms) {
          if (gotAlbum) return { verified: true, stoneAlbum: gotAlbum };
          if (isStoneRegisteredInAlbum(window.__latestStoneAlbum, stoneId)) {
            return { verified: true, stoneAlbum: window.__latestStoneAlbum };
          }
          const nowItems = readBagItems();
          const sameSlot = nowItems.find(it =>
            it &&
            Number(it.slot) === Number(slot) &&
            it.stone &&
            String(it.stone.id) === String(stoneId) &&
            Number(it.qty ?? 1) > 0
          );
          if (!sameSlot) {
            return { verified: true, stoneAlbum: window.__latestStoneAlbum || null };
          }
          await new Promise(r => setTimeout(r, 120));
        }
        const verified = isStoneRegisteredInAlbum(window.__latestStoneAlbum, stoneId);
        return { verified, stoneAlbum: window.__latestStoneAlbum || null };
      } finally {
        if (typeof unsub === 'function') {
          try { unsub(); } catch (_) {}
        }
      }
    };

    const findBagDepositSlot = (items, targetStoneId, maxTierRank) => {
      const matches = (items || []).filter(it => isRegistrableStoneItem(it, targetStoneId, maxTierRank));
      if (!matches.length) return null;
      matches.sort((a, b) => {
        const dt = getTierRank(a.stone.tier) - getTierRank(b.stone.tier);
        if (dt !== 0) return dt;
        const dc = Number(Boolean(a.stone.corrupted)) - Number(Boolean(b.stone.corrupted));
        if (dc !== 0) return dc;
        return Number(a.slot) - Number(b.slot);
      });
      return matches[0];
    };

    const findNewlyAcquiredSlot = (beforeMap, curBag, targetStoneId) => {
      const matches = (curBag || []).filter(it => {
        if (!isRegistrableStoneItem(it, targetStoneId, null)) return false;
        const sNum = Number(it.slot);
        if (!beforeMap.has(sNum)) return true;
        return beforeMap.get(sNum) !== slotSig(it);
      });
      if (!matches.length) return null;
      matches.sort((a, b) => {
        const dt = getTierRank(a.stone.tier) - getTierRank(b.stone.tier);
        if (dt !== 0) return dt;
        const dc = Number(Boolean(a.stone.corrupted)) - Number(Boolean(b.stone.corrupted));
        if (dc !== 0) return dc;
        const dr = (Number(a.stone.refine) || 0) - (Number(b.stone.refine) || 0);
        if (dr !== 0) return dr;
        return Number(a.slot) - Number(b.slot);
      });
      return matches[0];
    };

    try {
      const stoneAlbum = await readLiveStoneAlbum(true);
      if (!isValidStoneAlbum(stoneAlbum)) {
        return { ok: false, reason: 'stone-album-unavailable' };
      }
      const info = readCharAndZeny();
      const filterModeVal = ${JSON.stringify(sanitizeFilterMode(filterMode, 'all'))};
      const allowIds = ${JSON.stringify(allowList)};
      const allowSet = allowIds !== null ? new Set(allowIds) : null;
      if (filterModeVal === 'stats' && (!allowSet || allowSet.size === 0)) {
        return { ok: true, action: 'empty_stat_filter', missIds: [], charName: info.charName, zeny: info.zeny, stoneAlbum };
      }

      const includeW3 = ${JSON.stringify(Boolean(includeWorld3))};
      const depositExisting = ${JSON.stringify(Boolean(depositExistingInBag))};
      const bagMaxRank = ${Number(safeMaxRank)};
      const maxPrice = ${Math.round(Number(maxPriceZeny) || 500000)};
      const reserve = ${Math.max(0, Math.round(Number(reserveZeny) || 0))};
      const candidateList = ${JSON.stringify(candidates.map(c => ({
        id: String(c.id),
        name: String(c.name || c.id),
        thai: String(c.thai || c.name || c.id),
        familyId: String(c.familyId || ''),
        familyThai: String(c.familyThai || ''),
        perStone: Array.isArray(c.perStone) ? c.perStone : []
      })))};
      const skipSet = new Set(${JSON.stringify((Array.isArray(skipStoneIds) ? skipStoneIds : []).map(String).filter(Boolean))});

      const eligibleMissing = [];
      for (const f of stoneAlbum.families) {
        if (!f || !Array.isArray(f.stones)) continue;
        if (!includeW3 && f.world3) continue;
        for (const s of f.stones) {
          if (!s || !s.id || s.registered) continue;
          const sid = String(s.id);
          if (skipSet.has(sid)) continue;
          if (allowSet !== null && !allowSet.has(sid)) continue;
          eligibleMissing.push({
            id: sid,
            name: String(s.name || sid),
            thai: String(s.thai || s.name || sid),
            familyId: String(f.id || ''),
            familyThai: String(f.thai || ''),
            perStone: Array.isArray(f.perStone) ? f.perStone : []
          });
        }
      }

      // Step 1: Deposit any eligible unrefined non-variant unlocked stone already in bag (free stats!)
      if (depositExisting && eligibleMissing.length > 0) {
        const bag = readBagItems();
        for (const ms of eligibleMissing) {
          const hit = findBagDepositSlot(bag, ms.id, bagMaxRank);
          if (!hit) continue;
          const reg = await waitRegisterConfirm(ms.id, hit.slot, 2800);
          if (reg.verified) {
            return {
              ok: true,
              action: 'deposited_from_bag',
              stoneId: ms.id,
              name: ms.name,
              thai: ms.thai,
              familyId: ms.familyId,
              familyThai: ms.familyThai,
              perStone: ms.perStone,
              price: 0,
              deposited: true,
              missIds: [],
              charName: info.charName,
              zeny: readCharAndZeny().zeny,
              stoneAlbum: reg.stoneAlbum || stoneAlbum
            };
          }
        }
      }

      // Step 2: Buy cheapest instant-buy non-variant missing stone under cap & reserve
      const spendable = info.zeny - reserve;
      if (spendable <= 0) {
        return { ok: true, action: 'insufficient_zeny', missIds: [], charName: info.charName, zeny: info.zeny, stoneAlbum };
      }
      if (!candidateList.length) {
        return { ok: true, action: 'no_candidates', missIds: [], charName: info.charName, zeny: info.zeny, stoneAlbum };
      }

      const missIds = [];
      let searchedCount = 0;

      for (let i = 0; i < candidateList.length; i++) {
        const cand = candidateList[i];
        if (!cand || !cand.id) continue;
        if (isStoneRegisteredInAlbum(stoneAlbum, cand.id) || skipSet.has(cand.id)) continue;
        if (allowSet !== null && !allowSet.has(cand.id)) continue;
        if (i > 0) await new Promise(r => setTimeout(r, 320));
        searchedCount++;

        const searchRes = await awaitReply('market_results', () => {
          room.send('market', {
            op: 'search',
            filters: {
              category: 'stone',
              stoneIds: [cand.id],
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
          if (!l || l.mine || !l.item || !l.item.stone) return false;
          if (String(l.item.stone.id || '') !== cand.id) return false;
          if (l.item.stone.variant) return false;
          if (l.item.bound) return false;
          if (l.item.expiresAt) return false;
          if (l.auctionEndsAt && Number(l.auctionEndsAt) > serverNow) return false;
          const price = Number(l.price) || 0;
          if (price <= 0 || price > maxPrice || price > curSpendable) return false;
          return true;
        });

        eligible.sort((a, b) => {
          const dp = (Number(a.price) || 0) - (Number(b.price) || 0);
          if (dp !== 0) return dp;
          const dt = getTierRank(a.item.stone.tier) - getTierRank(b.item.stone.tier);
          if (dt !== 0) return dt;
          const dc = Number(Boolean(a.item.stone.corrupted)) - Number(Boolean(b.item.stone.corrupted));
          if (dc !== 0) return dc;
          const dr = (Number(a.item.stone.refine) || 0) - (Number(b.item.stone.refine) || 0);
          if (dr !== 0) return dr;
          return (Number(a.listingId) || 0) - (Number(b.listingId) || 0);
        });

        const best = eligible[0] || null;
        if (!best) {
          missIds.push(cand.id);
          continue;
        }

        const beforeInfo = readCharAndZeny();
        const buyPrice = Number(best.price) || 0;
        if (buyPrice <= 0 || buyPrice > maxPrice || (beforeInfo.zeny - reserve) < buyPrice) {
          return { ok: true, action: 'insufficient_zeny', missIds, searchedCount, charName: beforeInfo.charName, zeny: beforeInfo.zeny, stoneAlbum };
        }

        // Snapshot bag slots BEFORE buy so we register ONLY the newly acquired stone slot!
        const beforeBag = readBagItems();
        const beforeSlotMap = new Map();
        for (const it of beforeBag) {
          const sNum = Number(it && it.slot);
          if (Number.isFinite(sNum)) beforeSlotMap.set(sNum, slotSig(it));
        }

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
          slotToRegister = findNewlyAcquiredSlot(beforeSlotMap, curBag, cand.id);
          if (slotToRegister) break;
          if (!retriedCollect && Date.now() - collectStart > 1200) {
            retriedCollect = true;
            try { room.send('market', { op: 'collect_all' }); } catch (_) {}
          }
          await new Promise(r => setTimeout(r, 200));
        }

        const afterBuyInfo = readCharAndZeny();
        const zenyDropped = beforeInfo.zeny > 0 && afterBuyInfo.zeny < beforeInfo.zeny;
        if (!slotToRegister && !zenyDropped && doneMsg && doneMsg.ok === false) {
          missIds.push(cand.id);
          continue;
        }
        if (!slotToRegister && !zenyDropped) {
          const lateBag = readBagItems();
          const lateHit = findNewlyAcquiredSlot(beforeSlotMap, lateBag, cand.id);
          if (!lateHit) {
            missIds.push(cand.id);
            continue;
          }
          slotToRegister = lateHit;
        }

        let deposited = false;
        let finalAlbum = window.__latestStoneAlbum || stoneAlbum;
        if (slotToRegister) {
          const reg = await waitRegisterConfirm(cand.id, slotToRegister.slot, 2800);
          deposited = Boolean(reg.verified);
          if (reg.stoneAlbum) finalAlbum = reg.stoneAlbum;
        }

        return {
          ok: true,
          action: deposited ? 'bought_and_deposited' : 'bought_pending_deposit',
          stoneId: cand.id,
          name: cand.name,
          thai: cand.thai,
          familyId: cand.familyId,
          familyThai: cand.familyThai,
          perStone: cand.perStone,
          price: buyPrice,
          listingId: Number(best.listingId),
          tier: String(best.item.stone.tier || '').toLowerCase(),
          deposited,
          missIds,
          searchedCount,
          charName: afterBuyInfo.charName,
          zeny: afterBuyInfo.zeny,
          stoneAlbum: finalAlbum
        };
      }

      return {
        ok: true,
        action: 'no_matching_listing',
        missIds,
        searchedCount,
        charName: info.charName,
        zeny: readCharAndZeny().zeny,
        stoneAlbum
      };
    } finally {
      if (sharedPause) window.resumeSniper();
      else setTimeout(() => { cfg.autoBuy = savedSniper.autoBuy; cfg.sniperAlert = savedSniper.sniperAlert; }, 400);
      window.__planMarketBuyInFlight = false;
      window.__isStoneBookBusy = false;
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

function formatMillionLabel(maxPriceZeny) {
  const m = Number(maxPriceZeny) / 1000000;
  if (m < 1) return `${Math.round(Number(maxPriceZeny) / 1000)}K`;
  return `${m.toFixed(2).replace(/\.?0+$/, '')}M`;
}

function createStoneBookService({
  loadProfiles,
  evalProfilePort,
  queryProfileState,
  isBusy,
  configFile = DEFAULT_CONFIG_FILE,
  clock = () => Date.now()
}) {
  let store = loadConfigFile(configFile);
  let timer = null;
  let ticking = false;
  const runtimeByProfile = new Map(); // pid -> { zeny, charName, online, inGame, busy, isJailed, bagStoneIds: Set<string>, bagItems: [] }
  const profileInFlight = new Set();
  const accountInFlight = new Set();
  const accountPendingStoneUntil = new Map(); // accKey -> Map<stoneId, expiresAt>

  const persist = () => saveConfigFile(configFile, store);

  function getAccountSkipStoneIds(accKey, now) {
    const out = new Set();
    if (!accKey) return out;
    const pendMap = accountPendingStoneUntil.get(accKey);
    if (pendMap) {
      for (const [sid, until] of pendMap.entries()) {
        if (until > now) out.add(String(sid));
        else pendMap.delete(sid);
      }
    }
    return out;
  }

  function markAccountPendingStone(accKey, stoneId, untilMs) {
    if (!accKey || !stoneId) return;
    if (!accountPendingStoneUntil.has(accKey)) accountPendingStoneUntil.set(accKey, new Map());
    accountPendingStoneUntil.get(accKey).set(String(stoneId), untilMs);
  }

  function clearAccountPendingStone(accKey, stoneId) {
    if (!accKey || !stoneId) return;
    const m = accountPendingStoneUntil.get(accKey);
    if (m) m.delete(String(stoneId));
  }

  function markStoneRegisteredInAlbumObj(album, stoneId) {
    if (!isValidStoneAlbum(album) || !stoneId) return false;
    const sid = String(stoneId);
    let changed = false;
    for (const f of album.families) {
      if (!f || !Array.isArray(f.stones)) continue;
      let allReg = f.stones.length > 0;
      for (const s of f.stones) {
        if (s && String(s.id) === sid && !s.registered) {
          s.registered = true;
          changed = true;
        }
        if (!s || !s.registered) allReg = false;
      }
      if (allReg && f.stones.length > 0) f.complete = true;
    }
    return changed;
  }

  function propagateRegisteredToAccountSiblings(profile, stoneId, allProfiles) {
    const sid = String(stoneId || '').trim();
    const accKey = normAccountKey(profile);
    if (!accKey || !sid) return;
    clearAccountPendingStone(accKey, sid);
    const profiles = allProfiles || ((typeof loadProfiles === 'function' ? loadProfiles() : []) || []);
    for (const sib of profiles) {
      if (!sib || !sib.id) continue;
      if (normAccountKey(sib) !== accKey) continue;
      const se = store.profiles[String(sib.id)];
      if (se && se.cachedBook) {
        markStoneRegisteredInAlbumObj(se.cachedBook, sid);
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

  function pushHistory(evt) {
    const entry = {
      ts: clock(),
      profileId: String(evt.profileId || ''),
      charName: String(evt.charName || ''),
      type: String(evt.type || 'info'),
      stoneId: String(evt.stoneId || ''),
      stoneName: String(evt.stoneName || ''),
      familyThai: String(evt.familyThai || ''),
      price: Math.max(0, Number(evt.price) || 0),
      bonusText: String(evt.bonusText || ''),
      message: String(evt.message || '')
    };
    store.history.unshift(entry);
    if (store.history.length > MAX_HISTORY) store.history.length = MAX_HISTORY;
  }

  function collectEligibleBagStoneIds(bagItems, missingStones, bagMaxTier) {
    const eligible = findBagEligibleStoneSlots(bagItems, missingStones, bagMaxTier);
    return new Set(eligible.map(e => e.stoneId));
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
        runtimeByProfile.set(pid, { online: false, inGame: false, busy: false, zeny: 0, charName: r.charName || '', bagItems: [] });
        return { ok: false, reason: 'not-connected' };
      }

      const rawBagItems = Array.isArray(r.bagItems) ? r.bagItems : [];
      runtimeByProfile.set(pid, {
        online: true,
        inGame: Boolean(r.inGame),
        busy: Array.isArray(r.busy) && r.busy.length > 0,
        zeny: Number(r.zeny) || 0,
        charName: String(r.charName || ''),
        bagItems: rawBagItems
      });

      const cleanAlbum = sanitizeStoneAlbum(r.stoneAlbum);
      if (r.ok && cleanAlbum) {
        entry.cachedBook = cleanAlbum;
        const accKey = normAccountKey(profile);
        if (accKey) {
          const allProfiles = (typeof loadProfiles === 'function' ? loadProfiles() : []) || [];
          for (const f of cleanAlbum.families) {
            for (const s of f.stones) {
              if (s.registered) propagateRegisteredToAccountSiblings(profile, s.id, allProfiles);
            }
          }
        }
        entry.lastScanAt = clock();
        entry.lastError = '';
        persist();
        return { ok: true, stoneAlbum: entry.cachedBook, bagItems: rawBagItems, zeny: Number(r.zeny) || 0 };
      }

      entry.lastError = String(r.reason || 'stone-album-unavailable');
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
      return { ok: false, busy: true, error: 'อีกตัวละครในไอดีเดียวกันกำลังซื้อ/ยัดศิลาอยู่' };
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

    const effFilter = resolveEffectiveFilter(entry, store.settings);
    if (effFilter.filterMode === 'stats' && effFilter.selectedStats.length === 0) {
      entry.lastAction = EMPTY_STAT_FILTER_MSG;
      entry.lastError = '';
      persist();
      return { ok: true, action: 'empty_stat_filter', message: EMPTY_STAT_FILTER_MSG };
    }

    profileInFlight.add(pid);
    if (accKey) accountInFlight.add(accKey);
    try {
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

      if (!entry.cachedBook) {
        const sc = await scanProfile(profile, { bulk: !opts.manual });
        if (!sc.ok && !entry.cachedBook) {
          return { ok: false, error: sc.reason || 'ไม่สามารถอ่านสมุดศิลาได้' };
        }
      }

      const rt = runtimeByProfile.get(pid) || {};
      const effectiveMaxMillion = entry.maxPriceMillion !== null ? entry.maxPriceMillion : store.settings.maxPriceMillion;
      const effectiveMaxPriceZeny = Math.round(effectiveMaxMillion * 1000000);
      const bookStats = computeStoneBookStats(
        entry.cachedBook,
        store.settings.includeWorld3,
        effFilter.filterMode,
        effFilter.selectedStats
      );
      const pendingSkipIds = getAccountSkipStoneIds(accKey, now);
      const filteredMissing = pendingSkipIds.size > 0
        ? bookStats.filteredMissingStones.filter(s => !pendingSkipIds.has(s.id))
        : bookStats.filteredMissingStones;

      const bagStoneIds = store.settings.depositExistingInBag
        ? collectEligibleBagStoneIds(rt.bagItems, filteredMissing, store.settings.bagMaxTier)
        : new Set();

      const candidates = selectCandidateStones(
        filteredMissing,
        entry.missCooldowns,
        now,
        MAX_CANDIDATES_PER_TICK,
        bagStoneIds
      );

      const allowedStoneIds = effFilter.filterMode === 'stats'
        ? filteredMissing.map(s => s.id)
        : null;

      const evalRes = await evalProfilePort(
        profile.debugPort,
        buildDepositAndBuyCode({
          depositExistingInBag: store.settings.depositExistingInBag,
          bagMaxTier: store.settings.bagMaxTier,
          includeWorld3: store.settings.includeWorld3,
          filterMode: effFilter.filterMode,
          allowedStoneIds,
          candidates,
          skipStoneIds: Array.from(pendingSkipIds),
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

      const cleanAlbum = sanitizeStoneAlbum(r.stoneAlbum);
      if (cleanAlbum) {
        entry.cachedBook = cleanAlbum;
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
      const stoneLabel = r.thai || r.name || r.stoneId || '';
      const bonusText = formatBonusText(r.perStone);
      const tsNow = clock();

      if (r.action === 'deposited_from_bag') {
        entry.depositedCount += 1;
        entry.lastAction = `ยัดศิลาจากกระเป๋า: ${stoneLabel}${bonusText ? ` (${bonusText})` : ''}`;
        entry.lastActionAt = tsNow;
        entry.lastError = '';
        if (entry.cachedBook && r.stoneId) {
          markStoneRegisteredInAlbumObj(entry.cachedBook, r.stoneId);
        }
        const curRt = runtimeByProfile.get(pid);
        if (curRt && Array.isArray(curRt.bagItems)) {
          curRt.bagItems = curRt.bagItems.filter(it => !(it && it.stone && String(it.stone.id) === String(r.stoneId)));
        }
        propagateRegisteredToAccountSiblings(profile, r.stoneId);
        pushHistory({
          profileId: pid,
          charName: charLabel,
          type: 'deposit',
          stoneId: r.stoneId,
          stoneName: stoneLabel,
          familyThai: r.familyThai || '',
          price: 0,
          bonusText,
          message: entry.lastAction
        });
      } else if (r.action === 'bought_and_deposited') {
        entry.boughtCount += 1;
        entry.depositedCount += 1;
        entry.totalSpent += Number(r.price) || 0;
        entry.lastAction = `ซื้อ+ยัดสมุด: ${stoneLabel} ราคา ${(Number(r.price) || 0).toLocaleString()} z${bonusText ? ` (${bonusText})` : ''}`;
        entry.lastActionAt = tsNow;
        entry.lastError = '';
        if (entry.cachedBook && r.stoneId) {
          markStoneRegisteredInAlbumObj(entry.cachedBook, r.stoneId);
        }
        propagateRegisteredToAccountSiblings(profile, r.stoneId);
        pushHistory({
          profileId: pid,
          charName: charLabel,
          type: 'buy_deposit',
          stoneId: r.stoneId,
          stoneName: stoneLabel,
          familyThai: r.familyThai || '',
          price: Number(r.price) || 0,
          bonusText,
          message: entry.lastAction
        });
      } else if (r.action === 'bought_pending_deposit') {
        entry.boughtCount += 1;
        entry.totalSpent += Number(r.price) || 0;
        entry.lastAction = `ซื้อแล้วรอยัดสมุด: ${stoneLabel} ราคา ${(Number(r.price) || 0).toLocaleString()} z`;
        entry.lastActionAt = tsNow;
        entry.lastError = '';
        markAccountPendingStone(accKey, r.stoneId, tsNow + MISS_COOLDOWN_MS);
        pushHistory({
          profileId: pid,
          charName: charLabel,
          type: 'buy_pending',
          stoneId: r.stoneId,
          stoneName: stoneLabel,
          familyThai: r.familyThai || '',
          price: Number(r.price) || 0,
          bonusText,
          message: entry.lastAction
        });
      } else if (r.action === 'empty_stat_filter') {
        entry.lastAction = EMPTY_STAT_FILTER_MSG;
        entry.lastError = '';
      } else if (r.action === 'insufficient_zeny') {
        entry.lastAction = 'เงิน Zeny หลังหักเงินสำรองไม่พอซื้อศิลา';
        entry.lastError = '';
      } else if (r.action === 'no_matching_listing') {
        entry.lastAction = `ค้น ${r.searchedCount || 0} ศิลา ไม่พบศิลาไม่แปรผันที่ราคา ≤ ${formatMillionLabel(effectiveMaxPriceZeny)}`;
        entry.lastError = '';
      } else {
        entry.lastAction = bookStats.missingCount === 0
          ? 'สมุดศิลาครบแล้ว!'
          : (bookStats.filteredMissingCount === 0 ? 'ไม่มีศิลาที่ตรงเงื่อนไข Stat เหลือให้ซื้อ' : 'ไม่มีรายการที่พร้อมค้นหาในรอบนี้');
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
    const now = clock();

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

    const albumsForCatalog = [];
    for (const p of profiles) {
      const e = store.profiles[String(p.id)];
      if (e && e.cachedBook) albumsForCatalog.push(e.cachedBook);
    }
    const { statGroups, discoveredStats } = buildStatCatalog(albumsForCatalog);

    let enabledCount = 0;
    let onlineCount = 0;
    let scannedCount = 0;
    let totalBought = 0;
    let totalDeposited = 0;
    let totalSpent = 0;
    let totalCatalogStones = 0;
    let totalFamilies = 0;

    const clients = profiles.map(p => {
      const pid = String(p.id);
      const entry = getOrCreateProfileEntry(pid);
      const rt = runtimeByProfile.get(pid) || {};
      const live = liveByPid.get(pid);
      const online = live ? Boolean(live.online) : Boolean(p.debugPort && rt.online !== false);
      const jailed = live ? Boolean(live.isJailed) : Boolean(p.isJailed || rt.isJailed);
      const scanned = Boolean(entry.cachedBook);
      if (entry.enabled) enabledCount++;
      if (online) onlineCount++;
      if (scanned) scannedCount++;
      totalBought += entry.boughtCount;
      totalDeposited += entry.depositedCount;
      totalSpent += entry.totalSpent;

      const effectiveMaxPriceMillion = entry.maxPriceMillion !== null ? entry.maxPriceMillion : store.settings.maxPriceMillion;
      const effectiveMaxPriceZeny = Math.round(effectiveMaxPriceMillion * 1000000);
      const effFilter = resolveEffectiveFilter(entry, store.settings);

      const stats = computeStoneBookStats(
        entry.cachedBook,
        store.settings.includeWorld3,
        effFilter.filterMode,
        effFilter.selectedStats
      );
      if (stats.totalStones > totalCatalogStones) totalCatalogStones = stats.totalStones;
      if (stats.totalFamilies > totalFamilies) totalFamilies = stats.totalFamilies;

      const bagStoneIds = collectEligibleBagStoneIds(
        rt.bagItems,
        stats.filteredMissingStones,
        store.settings.bagMaxTier
      );
      const preview = buildMissingPreview(
        stats.filteredMissingStones,
        bagStoneIds,
        entry.missCooldowns,
        now,
        MISSING_PREVIEW_LIMIT
      );

      return {
        profileId: pid,
        name: String(p.name || pid),
        characterName: String((live && live.charName) || rt.charName || p.lastCharName || p.characterName || ''),
        account: String(p.account || ''),
        online,
        jailed,
        zeny: online ? (Number((live && live.zeny) || rt.zeny) || 0) : 0,
        enabled: Boolean(entry.enabled),
        maxPriceMillion: entry.maxPriceMillion,
        effectiveMaxPriceMillion,
        effectiveMaxPriceZeny,
        filterMode: entry.filterMode,
        selectedStats: entry.selectedStats,
        effectiveFilterMode: effFilter.filterMode,
        effectiveSelectedStats: effFilter.selectedStats,
        inFlight: Boolean(profileInFlight.has(pid) || rt.busy),
        scanned,
        lastScanAt: entry.lastScanAt,
        registeredCount: stats.registeredCount,
        totalStones: stats.totalStones,
        missingCount: stats.missingCount,
        filteredMissingCount: stats.filteredMissingCount,
        completeFamilies: stats.completeFamilies,
        totalFamilies: stats.totalFamilies,
        bonusSummary: stats.bonusSummary,
        bagReadyCount: preview.bagReadyCount,
        missingPreview: preview.missingPreview,
        familiesSummary: stats.familiesSummary,
        boughtCount: entry.boughtCount,
        depositedCount: entry.depositedCount,
        totalSpent: entry.totalSpent,
        lastAction: entry.lastAction,
        lastActionAt: entry.lastActionAt,
        lastError: entry.lastError
      };
    });

    return {
      success: true,
      settings: sanitizeSettings(store.settings, DEFAULT_SETTINGS),
      statGroups,
      discoveredStats,
      summary: {
        enabledCount,
        onlineCount,
        scannedCount,
        totalBought,
        totalDeposited,
        totalSpent,
        totalCatalogStones,
        totalFamilies
      },
      clients,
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

  function applyToggleFields(entry, body) {
    if (body.enabled !== undefined) entry.enabled = Boolean(body.enabled);
    if (Object.prototype.hasOwnProperty.call(body, 'maxPriceMillion')) {
      const raw = body.maxPriceMillion;
      entry.maxPriceMillion = (raw === null || raw === '' || Number(raw) <= 0)
        ? null
        : roundMillion(clampNumber(raw, 0.001, 500, store.settings.maxPriceMillion));
    }
    if (Object.prototype.hasOwnProperty.call(body, 'filterMode')) {
      const fm = body.filterMode;
      const cleared = (fm === null || fm === '' || fm === 'inherit');
      entry.filterMode = cleared
        ? null
        : (fm === 'stats' ? 'stats' : 'all');
      if (cleared && !Object.prototype.hasOwnProperty.call(body, 'selectedStats')) {
        entry.selectedStats = null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'selectedStats')) {
      const ss = body.selectedStats;
      entry.selectedStats = (ss === null)
        ? null
        : (Array.isArray(ss) ? sanitizeSelectedStats(ss) : null);
    }
  }

  async function handleRoute(req, res, pathname, sendJSON) {
    if (!pathname.startsWith('/api/stone-book')) return false;

    if (pathname === '/api/stone-book' && req.method === 'GET') {
      sendJSON(await buildState());
      return true;
    }

    if (pathname === '/api/stone-book/settings' && req.method === 'POST') {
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

    if (pathname === '/api/stone-book/toggle' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || typeof body !== 'object') {
        sendJSON({ success: false, error: 'Invalid JSON' }, 400);
        return true;
      }
      const hasList = Array.isArray(body.profileIds);
      const hasSingle = body.profileId !== undefined && body.profileId !== null && String(body.profileId) !== '';
      if (!hasList && !hasSingle) {
        sendJSON({ success: false, error: 'ต้องระบุ profileId หรือ profileIds' }, 400);
        return true;
      }
      const onlyOnline = Boolean(body.onlyOnline);

      if (hasList) {
        const ids = body.profileIds.map(String).filter(Boolean);
        for (const id of ids) {
          applyToggleFields(getOrCreateProfileEntry(id), body);
        }
      } else if (String(body.profileId) === '*') {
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
          applyToggleFields(getOrCreateProfileEntry(p.id), body);
        }
      } else {
        applyToggleFields(getOrCreateProfileEntry(String(body.profileId)), body);
      }

      persist();
      sendJSON({ success: true, state: await buildState() });
      return true;
    }

    if (pathname === '/api/stone-book/scan-now' && req.method === 'POST') {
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

    if (pathname === '/api/stone-book/run-once' && req.method === 'POST') {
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
        error: ok ? undefined : String((result && result.error) || 'สั่งซื้อ+ยัดศิลาไม่สำเร็จ'),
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
  createStoneBookService,
  DEFAULT_SETTINGS,
  BOOK_STAT_GROUPS,
  TIER_RANK,
  BAG_MAX_TIER_RANK,
  BUSY_FLAGS,
  EMPTY_STAT_FILTER_MSG,
  sanitizeSettings,
  sanitizeProfileEntry,
  sanitizeStoneAlbum,
  isValidStoneAlbum,
  resolveEffectiveFilter,
  getStatLabel,
  formatBonusText,
  getMatchedStatGroups,
  stoneMatchesStatFilter,
  computeStoneBookStats,
  buildStatCatalog,
  findBagEligibleStoneSlots,
  pickBestStoneListing,
  selectCandidateStones,
  buildMissingPreview,
  buildScanProfileCode,
  buildDepositAndBuyCode,
  isJailMapName
};
