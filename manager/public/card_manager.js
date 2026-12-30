// PmheeAether Manager — Card Market Price & Velocity Tracker + Multi-Card Farm Map Distributor (card_manager.js)
// Backend: manager/card_market_api.js + Central DB (/v1/aetheria/machine/card-market)
(function () {
  'use strict';

  const API = (typeof API_BASE === 'string' ? API_BASE : '') + '/api/cards';
  const BOOK_API = (typeof API_BASE === 'string' ? API_BASE : '') + '/api/card-book';
  const STORAGE_ACTIVE_TAB_KEY = 'pelican_cd_active_tab';
  const STORAGE_CB_ONLINE_ONLY_KEY = 'pelican_cb_online_only';
  const CB_PRICE_PRESETS = [0.5, 1, 2, 5, 10];

  // Canonical stat groups (shared contract with StoneBookUI & backend)
  const CANONICAL_PRIMARY_STATS = [
    { id: 'ATK', label: 'ATK' },
    { id: 'MATK', label: 'MATK' },
    { id: 'CRI', label: 'CRIT' },
    { id: 'HP', label: 'Max HP' },
    { id: 'DEF', label: 'DEF' },
    { id: 'MDEF', label: 'MDEF' },
    { id: 'HIT', label: 'HIT' },
    { id: 'FLEE', label: 'FLEE' },
    { id: 'SP', label: 'Max SP' },
    { id: 'ASPD', label: 'ASPD' }
  ];
  const CANONICAL_SECONDARY_STATS = [
    { id: 'STR', label: 'STR' },
    { id: 'AGI', label: 'AGI' },
    { id: 'VIT', label: 'VIT' },
    { id: 'INT', label: 'INT' },
    { id: 'DEX', label: 'DEX' },
    { id: 'LUK', label: 'LUK' },
    { id: 'DMG_RED', label: 'ลดดาเมจ/บล็อก' },
    { id: 'VS_BOSS', label: 'ตีบอส/ขนาด' },
    { id: 'HEAL', label: 'ฮีล/ยา %' }
  ];
  const CANONICAL_STAT_ID_SET = new Set([
    ...CANONICAL_PRIMARY_STATS.map(s => s.id),
    ...CANONICAL_SECONDARY_STATS.map(s => s.id)
  ]);
  const CB_STAT_LABEL_MAP = new Map([
    ...CANONICAL_PRIMARY_STATS.map(s => [s.id, s.label]),
    ...CANONICAL_SECONDARY_STATS.map(s => [s.id, s.label])
  ]);

  const CARD_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="4" y="3" width="13" height="18" rx="2.5" fill="rgba(251,191,36,0.14)"/>' +
    '<path d="M17 6h1.5A2.5 2.5 0 0 1 21 8.5v10a2.5 2.5 0 0 1-2.5 2.5H9"/>' +
    '<path d="M10.5 7.5l1.3 2.6 2.9.4-2.1 2 .5 2.9-2.6-1.4-2.6 1.4.5-2.9-2.1-2 2.9-.4 1.3-2.6z" fill="currentColor" stroke="none"/>' +
    '</svg>';

  const esc = s =>
    String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  const toast = (t, k) => (typeof window.showToast === 'function' ? window.showToast(t, k) : console.log('[CardMarket]', t));
  const fmt = n => (n == null || isNaN(n) || Number(n) <= 0 ? '—' : Number(n).toLocaleString('th-TH'));

  const SLOT_LABELS = {
    all: 'ทั้งหมด',
    listed: '🟢 มีวางขาย',
    Weapon: '🗡️ อาวุธ',
    Armor: '🥋 เกราะ',
    Shield: '🛡️ โล่',
    Helmet: '🪖 หมวก',
    Cape: '🧣 ผ้าคลุม',
    Boot: '🥾 รองเท้า',
    Accessory: '💍 ประดับ'
  };

  const MAP_LEVEL_LABELS = {
    'สวนนักผจญภัยมือใหม่': 'Lv.1-3',
    'ทุ่งโคลเวอร์': 'Lv.1-5',
    'ทุ่งหญ้าตะวันออก': 'Lv.1-5',
    'ไร่ซันเกรน': 'Lv.1-6',
    'ถนนต้นหลิว': 'Lv.6-12',
    'ทะเลสาบอาซูร์': 'Lv.12-20',
    'ป่ามูนลีฟ': 'Lv.14-22',
    'เส้นทางก็อบลิน': 'Lv.16-20',
    'เหมืองคริสตัลเก่า': 'Lv.18-28',
    'ค่ายออร์ค': 'Lv.22-32',
    'ถ้ำเอมเบอร์': 'Lv.22-32',
    'ที่ราบสูงเกล': 'Lv.25-35',
    'แอ่งเวอร์แดนท์': 'Lv.30-40',
    'ช่องเขาฟรอสต์พีค': 'Lv.35-45',
    'ชายฝั่งปะการัง': 'Lv.40-50',
    'ซากโบราณสถาน': 'Lv.45-55',
    'สุสานเงา': 'Lv.50-60',
    'หนองพิษ': 'Lv.60-70',
    'โบสถ์อเวจี': 'Lv.80-95',
    'บึงรากเน่า': 'Lv.90-105',
    'บัลลังก์ราชาลิช': 'Lv.105',
    'เนินทรายแผดเผา': 'Lv.100-115',
    'พีระมิดจมทราย': 'Lv.115-130',
    'สุสานฟาโรห์': 'Lv.135',
    'แกนลาวา': 'Lv.135-150',
    'แดนลาวา': 'Lv.135-150',
    'ดินแดนน้ำแข็ง': 'Lv.150-160',
    'ทะเลสาบกระจกรูน': 'Lv.150-160 ⭐',
    'ป่ารูนใต้': 'Lv.152-157 ⭐',
    'ที่ราบศิลา': 'Lv.155-165',
    'ถ้ำบัลลังก์น้ำแข็ง': 'Lv.160',
    'ผาลอยรูนฟ้า': 'Lv.160-170 ⭐',
    'ดินแดนสำรวจ': 'Lv.160-182',
    'สุสานรูนโบราณ': 'Lv.165-175',
    'ยอดหอคอยสายฟ้า': 'Lv.170',
    'คุกใต้ดินรูน': 'Lv.170-190',
    'พฤกษารูนโลก': 'Lv.170-180 ⭐',
    'ป่ารูนเรืองแสง': 'Lv.175-185 ⭐',
    'หุบสุสานมังกรรูน': 'Lv.180-190 ⭐',
    'รากรูนโลก': 'Lv.190-200 ⭐',
    'หัวใจรากรูน': 'Lv.200',
    // World 1 — Sandcliff Caves (ถ้ำผาทราย)
    'เหมืองหินทรายร้าง': 'Lv.60-80',
    'โพรงอำพัน': 'Lv.100-120',
    'ห้องรากลึก': 'Lv.120-140',
    // World 3 — Shattered Sky Realm (อาณาจักรฟ้าแตก) · 2-Star
    'ทุ่งดอกไม้ชายป่า': 'Lv.200-206 ⭐⭐',
    'ทะเลทรายเทวรูป': 'Lv.204-210 ⭐⭐',
    'ทุ่งผลึก': 'Lv.208-215 ⭐⭐',
    'ถ้ำหมอกวิญญาณ': 'Lv.208-215 ⭐⭐',
    'ทุ่งลาวาดำ': 'Lv.212-220 ⭐⭐',
    // World 3 — Shattered Sky Realm (อาณาจักรฟ้าแตก) · 3-Star
    'ป่าดึกดำบรรพ์': 'Lv.215-222 ⭐⭐⭐',
    'ค่ายออคป่าสน': 'Lv.222-230 ⭐⭐⭐',
    'หุบลาวาลึก': 'Lv.225-232 ⭐⭐⭐',
    'ต้นไม้บรรพกาล': 'Lv.228-235 ⭐⭐⭐',
    'ยอดผลึกน้ำแข็ง': 'Lv.230-238 ⭐⭐⭐',
    // World 3 — Shattered Sky Realm (อาณาจักรฟ้าแตก) · 2 Purple Moons
    'ถ้ำวิญญาณครวญ': 'Lv.210-217 🌙🌙',
    'ถ้ำธารน้ำแข็ง': 'Lv.218-225 🌙🌙'
  };

  function getMapLevelLabel(mapName, fallbackMonsterLv) {
    const clean = String(mapName || '')
      .replace(/\s*\(Lv\..*?\)/i, '')
      .replace(/\s*Lv\.\s*\d+(?:-\d+)?/i, '')
      .trim();
    if (!clean) return '';
    if (MAP_LEVEL_LABELS[clean]) return MAP_LEVEL_LABELS[clean];
    if (Number(fallbackMonsterLv) > 0) return `Lv.${Number(fallbackMonsterLv)}`;
    return '';
  }

  function formatMapWithLevel(mapName, fallbackMonsterLv) {
    const raw = String(mapName || '').trim();
    if (!raw) return '';
    if (/Lv\.\s*\d+/i.test(raw)) return raw;
    const lv = getMapLevelLabel(raw, fallbackMonsterLv);
    return lv ? `${raw} ${lv}` : raw;
  }

  let state = {
    cards: [],
    clients: [],
    parties: [],
    overrides: {},
    scanning: false,
    lastFullSweepAt: 0
  };

  let isOpen = false;
  let farmPanelOpen = false;
  let pollTimer = null;
  let searchQuery = '';
  let sortMode = 'velocity_desc';
  let slotFilter = 'all';
  let minMonsterLv = null;
  let maxMonsterLv = null;

  // Active drawer tab ('market' | 'book' | 'stone-book')
  function loadSavedActiveTab() {
    try {
      const v = localStorage.getItem(STORAGE_ACTIVE_TAB_KEY);
      if (v === 'book' || v === 'market' || v === 'stone-book') return v;
    } catch (_) {}
    return 'market';
  }
  function loadSavedCbOnlineOnly() {
    try {
      const v = localStorage.getItem(STORAGE_CB_ONLINE_ONLY_KEY);
      if (v === '0') return false;
      if (v === '1') return true;
    } catch (_) {}
    return true;
  }

  let activeTab = loadSavedActiveTab();
  let cbOnlineOnly = loadSavedCbOnlineOnly();
  let cbSearchQuery = '';
  let cbHistoryCollapsed = false;
  let cbSettingsDirty = false;
  let cbSavingSettings = false;
  let cbPendingSave = false;
  let cbScanningAll = false;
  const cbScanningIds = new Set();
  const cbRunningIds = new Set();
  const cbExpandedIds = new Set();
  const cbFilterEditorOpenIds = new Set();
  const cbProfileFilterDrafts = new Map();
  let cbPollTimer = null;
  let cbLastSaveText = '';
  let cbDraftFilterMode = 'all';
  let cbDraftSelectedStats = [];
  let cbState = {
    loaded: false,
    settings: {
      maxPriceMillion: 1,
      maxPriceZeny: 1000000,
      reserveZeny: 200000,
      buyCooldownSec: 20,
      depositExistingInBag: true,
      includeNightAlbum: true,
      filterMode: 'all',
      selectedStats: []
    },
    summary: {
      enabledCount: 0,
      onlineCount: 0,
      totalBought: 0,
      totalDeposited: 0,
      totalSpent: 0,
      totalCatalogCards: 0
    },
    statGroups: [],
    profiles: [],
    history: []
  };

  function getCardMonsterLevels(c) {
    const lvs = [];
    if (c && Array.isArray(c.monsters)) {
      for (const mo of c.monsters) {
        const lv = Number(mo && (mo.level ?? mo.lv));
        if (Number.isFinite(lv) && lv > 0) lvs.push(lv);
      }
    }
    if (lvs.length === 0 && c && Array.isArray(c.maps)) {
      for (const mp of c.maps) {
        const lv = Number(mp && mp.monsterLevel);
        if (Number.isFinite(lv) && lv > 0) lvs.push(lv);
      }
    }
    return lvs;
  }

  // Multi-card selection state
  const selectedCardIds = new Set(); // Set<number>
  const selectedCardMaps = new Map(); // Map<number, string>
  const selectedProfileIds = new Set(); // Set<string>
  const collapsedClientGroups = new Set(); // Set<string>
  let profilesInitializedForPanel = false;

  function isPriestClassName(cls) {
    return /^(priest|acolyte|พระ)$/i.test(String(cls || '').trim());
  }

  function isClientOnline(cl) {
    if (!cl) return false;
    if (Array.isArray(window.currentProfiles) && window.currentProfiles.length > 0) {
      const liveProf = window.currentProfiles.find(p => p && String(p.id) === String(cl.id));
      if (liveProf) return Boolean(liveProf.isRunning);
    }
    return Boolean(cl.online || cl.isOnline || cl.isRunning);
  }

  function buildClientPartyGrouping() {
    const liveParties =
      window.__partyManagerData &&
      Array.isArray(window.__partyManagerData.parties) &&
      window.__partyManagerData.parties.length > 0
        ? window.__partyManagerData.parties
        : Array.isArray(state.parties)
        ? state.parties
        : [];

    const clientById = new Map(state.clients.map(c => [String(c.id), c]));
    const roleMap = new Map();
    const partyGroups = [];

    liveParties.forEach((party, idx) => {
      if (!party) return;
      const pIndex = party.index || idx + 1;
      const leaderId = String((party.leader && party.leader.id) || party.leaderId || '');
      const rawMembers = Array.isArray(party.members)
        ? party.members.map(m => (m && m.id ? String(m.id) : '')).filter(Boolean)
        : Array.isArray(party.memberIds)
        ? party.memberIds.map(String).filter(Boolean)
        : [];
      const allIds = Array.from(new Set([leaderId, ...rawMembers].filter(Boolean)));
      const rawSlots = [party.leader, ...(Array.isArray(party.members) ? party.members : [])].filter(Boolean);
      const slotById = new Map(rawSlots.map(s => [String(s.id), s]));

      let anchorPriestId = null;
      for (const pid of allIds) {
        const cl = clientById.get(pid);
        const slot = slotById.get(pid);
        const cls = (cl && cl.charClass) || (slot && slot.charClass) || '';
        if (isPriestClassName(cls)) {
          anchorPriestId = pid;
          break;
        }
      }

      for (const pid of allIds) {
        const isLeader = pid === leaderId;
        const isAnchorPriest = pid === anchorPriestId;
        roleMap.set(pid, {
          partyId: String(party.id),
          partyIndex: pIndex,
          isLeader,
          isAnchorPriest
        });
      }

      const partyClients = allIds.map(pid => clientById.get(pid)).filter(Boolean);
      partyClients.sort((a, b) => {
        const ra = roleMap.get(String(a.id)) || {};
        const rb = roleMap.get(String(b.id)) || {};
        const score = r => (r.isLeader ? 0 : r.isAnchorPriest ? 1 : 2);
        return score(ra) - score(rb);
      });

      if (partyClients.length === 0) return;

      const leaderCl = clientById.get(leaderId) || partyClients[0];
      const leaderSlot = slotById.get(leaderId) || {};
      const leaderName =
        (leaderCl && (leaderCl.charName || leaderCl.name)) ||
        leaderSlot.charName ||
        leaderSlot.profileName ||
        'หัวตี้';

      const priestCl = anchorPriestId ? clientById.get(anchorPriestId) : null;
      const priestSlot = anchorPriestId ? slotById.get(anchorPriestId) : null;
      const priestName = priestCl
        ? priestCl.charName || priestCl.name
        : priestSlot
        ? priestSlot.charName || priestSlot.profileName
        : '';

      const anchorMapRaw =
        (priestCl && priestCl.currentMap) ||
        (leaderCl && leaderCl.currentMap) ||
        (priestSlot && priestSlot.mapName) ||
        leaderSlot.mapName ||
        '';
      const mapLabel = anchorMapRaw ? formatMapWithLevel(anchorMapRaw) : 'ในเมือง/ออฟไลน์';
      const onlineCount = partyClients.filter(isClientOnline).length;
      const selectedCount = partyClients.filter(c => selectedProfileIds.has(String(c.id))).length;

      partyGroups.push({
        key: 'party:' + String(party.id),
        partyId: String(party.id),
        partyIndex: pIndex,
        leaderName,
        priestName,
        mapLabel,
        expMode: party.expMode || 'even-share',
        max: party.max || 6,
        clients: partyClients,
        onlineCount,
        selectedCount
      });
    });

    const soloClients = state.clients.filter(c => !roleMap.has(String(c.id)));
    const orderedClients = [...partyGroups.flatMap(g => g.clients), ...soloClients];

    return {
      hasParties: partyGroups.length > 0,
      partyGroups,
      soloClients,
      roleMap,
      orderedClients
    };
  }

  let busyScan = false;
  let busyRefreshOne = false;
  let busyApplyFarm = false;
  let scannedOnFirstOpen = false;

  function relTime(ms) {
    if (!ms || ms <= 0) return 'ยังไม่เคยสแกน';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return `${diffSec} วินาทีที่แล้ว`;
    const m = Math.floor(diffSec / 60);
    if (m < 60) return `${m} นาทีที่แล้ว`;
    const h = Math.floor(m / 60);
    return `${h} ชม. ที่แล้ว`;
  }

  function ensureCardDefaultMap(cardId) {
    const cid = Number(cardId);
    const card = state.cards.find(c => Number(c.id) === cid);
    if (!card) return '';
    const maps = Array.isArray(card.maps) ? card.maps : [];
    const cur = selectedCardMaps.get(cid);
    if (cur && maps.some(m => m.map === cur)) return cur;
    const ovMatch = Object.values(state.farmOverrides || {}).find(ov => Number(ov && ov.cardId) === cid && ov.mapName && maps.some(m => m.map === ov.mapName));
    if (ovMatch) {
      selectedCardMaps.set(cid, ovMatch.mapName);
      return ovMatch.mapName;
    }
    const defMap = maps.length > 0 ? maps[0].map : '';
    if (defMap) selectedCardMaps.set(cid, defMap);
    return defMap;
  }

  function ensureDefaultSelectedProfiles() {
    if (profilesInitializedForPanel && selectedProfileIds.size > 0) return;
    selectedProfileIds.clear();
    for (const c of state.clients) {
      if (isClientOnline(c)) selectedProfileIds.add(String(c.id));
    }
    if (selectedProfileIds.size === 0) {
      for (const c of state.clients) selectedProfileIds.add(String(c.id));
    }
    profilesInitializedForPanel = true;
  }

  function computeScreenDistribution() {
    const activeCards = [];
    for (const cid of selectedCardIds) {
      const card = state.cards.find(c => Number(c.id) === Number(cid));
      if (!card) continue;
      const mapName = ensureCardDefaultMap(cid);
      activeCards.push({ card, mapName });
    }

    const { orderedClients } = buildClientPartyGrouping();
    const chosenClients = orderedClients.filter(cl => selectedProfileIds.has(String(cl.id)));
    const M = activeCards.length;
    const N = chosenClients.length;

    const buckets = activeCards.map((ac, idx) => {
      const baseQuota = M > 0 ? Math.floor(N / M) + (idx < (N % M) ? 1 : 0) : 0;
      return {
        card: ac.card,
        mapName: ac.mapName,
        quota: baseQuota,
        profileIds: [],
        clientNames: []
      };
    });

    const byProfileId = new Map();
    if (M === 0 || N === 0) {
      return { buckets, byProfileId };
    }

    const unassigned = [];
    // Pass 1: keep screens that are already on or locked to one of the selected cards' maps in that bucket (up to quota)
    for (const cl of chosenClients) {
      const pid = String(cl.id);
      const curOv = String(cl.overrideFarmMap || '').trim();
      const curMap = String(cl.currentMap || '').trim();
      const matchedBucket = buckets.find(
        b =>
          b.mapName &&
          b.profileIds.length < b.quota &&
          (Number(cl.overrideCardId) === Number(b.card.id) || curOv === b.mapName || curMap === b.mapName)
      );
      if (matchedBucket) {
        matchedBucket.profileIds.push(pid);
        matchedBucket.clientNames.push(cl.charName || cl.name);
        byProfileId.set(pid, { card: matchedBucket.card, mapName: matchedBucket.mapName });
      } else {
        unassigned.push(cl);
      }
    }

    // Pass 2: fill remaining bucket quotas evenly in order
    let bIdx = 0;
    for (const cl of unassigned) {
      while (bIdx < buckets.length && buckets[bIdx].profileIds.length >= buckets[bIdx].quota) {
        bIdx++;
      }
      if (bIdx >= buckets.length) break;
      const b = buckets[bIdx];
      const pid = String(cl.id);
      b.profileIds.push(pid);
      b.clientNames.push(cl.charName || cl.name);
      byProfileId.set(pid, { card: b.card, mapName: b.mapName });
    }

    return { buckets, byProfileId };
  }

  function buildDOM() {
    if (document.getElementById('cd-tab')) return;

    const tab = document.createElement('button');
    tab.className = 'cd-tab';
    tab.id = 'cd-tab';
    tab.type = 'button';
    tab.title = 'เช็คราคาการ์ดทั้งหมด & เปลี่ยนแมพฟาร์ม';
    tab.setAttribute('aria-label', 'เปิดหน้าเช็คราคาการ์ดทั้งหมด');
    tab.innerHTML = CARD_SVG + '<span class="cd-tab-badge" id="cd-tab-badge"></span>';

    const scrim = document.createElement('div');
    scrim.className = 'cd-scrim';
    scrim.id = 'cd-scrim';

    const drawer = document.createElement('aside');
    drawer.className = 'cd-drawer';
    drawer.id = 'cd-drawer';
    drawer.setAttribute('aria-label', 'เช็คราคาการ์ดและเปลี่ยนแมพฟาร์ม');

    const slotPillsHtml = Object.keys(SLOT_LABELS)
      .map(k => `<button type="button" class="cd-slot-pill${k === 'all' ? ' on' : ''}" data-slot="${esc(k)}">${esc(SLOT_LABELS[k])}</button>`)
      .join('');

    drawer.innerHTML = `
      <header class="cd-head">
        <div class="cd-head-icon">${CARD_SVG}</div>
        <div class="cd-head-title">
          <h2 id="cd-head-h2">🃏 เช็คราคาการ์ด & เปลี่ยนแมพฟาร์ม</h2>
          <p id="cd-head-sub">ติ๊กเลือกได้หลายการ์ดเพื่อเฉลี่ยจอฟาร์มอัตโนมัติ · ซิงค์ราคากลางทุกเครื่อง</p>
        </div>
        <button class="cd-top-farm-btn cd-market-only" id="cd-top-farm-btn" type="button" title="เปิดแผงเลือกจอและเฉลี่ยจอไปฟาร์มตามการ์ดที่เลือก">🗺️ เปลี่ยนแมพฟาร์ม</button>
        <button class="cd-scan-btn cd-market-only" id="cd-scan-btn" type="button" title="สแกนราคาการ์ดในตลาดและอัปเดตขึ้นฐานข้อมูลกลางทันที">🔄 เช็คราคา</button>
        <button class="cd-close" id="cd-close" type="button" aria-label="ปิด">✕</button>
      </header>

      <nav class="cd-mode-switcher" id="cd-mode-switcher" role="tablist" aria-label="โหมดจัดการการ์ดและศิลา">
        <button type="button" class="cd-mode-tab${activeTab === 'market' ? ' on' : ''}" id="cd-mode-market" data-cd-tab="market" data-mode="market" role="tab" aria-selected="${activeTab === 'market' ? 'true' : 'false'}">
          <span>🃏 ราคา &amp; ฟาร์ม</span>
        </button>
        <button type="button" class="cd-mode-tab${activeTab === 'book' ? ' on' : ''}" id="cd-mode-book" data-cd-tab="book" data-mode="book" role="tab" aria-selected="${activeTab === 'book' ? 'true' : 'false'}">
          <span>📖 ซื้อการ์ดยัดสมุด</span>
          <span class="cd-mode-badge" id="cd-mode-book-badge"></span>
        </button>
        <button type="button" class="cd-mode-tab${activeTab === 'stone-book' ? ' on' : ''}" id="cd-mode-stone-book" data-cd-tab="stone-book" data-mode="stone-book" role="tab" aria-selected="${activeTab === 'stone-book' ? 'true' : 'false'}">
          <span>🪨 ซื้อศิลายัดสมุด</span>
          <span class="cd-mode-badge" id="cd-stone-book-active-badge"></span>
        </button>
      </nav>

      <div class="cd-market-pane" id="cd-market-pane">
      <section class="cd-summary">
        <div class="cd-sum-box">
          <span>การ์ดที่มีวางขาย</span>
          <b id="cd-sum-listed">0 / 183 ใบ</b>
          <small id="cd-sum-updated">กำลังโหลดข้อมูล...</small>
        </div>
        <div class="cd-sum-box">
          <span>ขายออกถี่สุด (24ชม.)</span>
          <b id="cd-sum-top-card">—</b>
          <small id="cd-sum-top-vel">เฉลี่ย — ใบ/ชม.</small>
        </div>
        <div class="cd-sum-box">
          <span>ราคาขายเฉลี่ยสูงสุด</span>
          <b id="cd-sum-top-avg-card">—</b>
          <small id="cd-sum-top-avg-val">ราคาเฉลี่ย — z</small>
        </div>
        <div class="cd-sum-box">
          <span>จอที่ฟาร์มแมพการ์ด</span>
          <b id="cd-sum-farming">0 จอ</b>
          <small id="cd-sum-farming-sub">ติ๊กเลือกการ์ดเพื่อเฉลี่ยจอไปฟาร์ม</small>
        </div>
      </section>

      <section class="cd-controls">
        <div class="cd-search-row">
          <input type="text" class="cd-search-inp" id="cd-search-inp" placeholder="🔍 ค้นหาชื่อการ์ด, มอนสเตอร์, แมพ, หรือสเตตัส..." autocomplete="off">
          <select class="cd-sort-sel" id="cd-sort-sel" title="เรียงลำดับรายการการ์ด">
            <option value="velocity_desc">🔥 ขายออกถี่สุด (เฉลี่ย/ชม.)</option>
            <option value="avg_price_desc">📊 ราคาเฉลี่ย: แพง → ถูก</option>
            <option value="avg_price_asc">📊 ราคาเฉลี่ย: ถูก → แพง</option>
            <option value="price_asc">💰 ราคาถูก → แพง</option>
            <option value="price_desc">💎 ราคาแพง → ถูก</option>
            <option value="listings_desc">📦 วางขายมากสุด</option>
            <option value="lv_asc">⚔️ เลเวลมอนต่ำ → สูง</option>
            <option value="lv_desc">⚔️ เลเวลมอนสูง → ต่ำ</option>
            <option value="name_asc">🔤 ชื่อการ์ด A → Z</option>
          </select>
        </div>
        <div class="cd-lv-row">
          <span class="cd-lv-lbl">👾 เลเวลมอน:</span>
          <input type="number" class="cd-lv-inp" id="cd-lv-min" min="1" max="999" step="1" placeholder="ต่ำสุด" title="เลเวลมอนสเตอร์ต่ำสุด (Min Lv.)">
          <span class="cd-lv-sep">–</span>
          <input type="number" class="cd-lv-inp" id="cd-lv-max" min="1" max="999" step="1" placeholder="สูงสุด" title="เลเวลมอนสเตอร์สูงสุด (Max Lv.)">
          <div class="cd-lv-presets" id="cd-lv-presets">
            <button type="button" class="cd-lv-preset" data-lv-min="1" data-lv-max="25" title="มอนสเตอร์ Lv. 1–25">1–25</button>
            <button type="button" class="cd-lv-preset" data-lv-min="26" data-lv-max="50" title="มอนสเตอร์ Lv. 26–50">26–50</button>
            <button type="button" class="cd-lv-preset" data-lv-min="51" data-lv-max="75" title="มอนสเตอร์ Lv. 51–75">51–75</button>
            <button type="button" class="cd-lv-preset" data-lv-min="76" data-lv-max="" title="มอนสเตอร์ Lv. 76 ขึ้นไป">76+</button>
          </div>
          <button type="button" class="cd-lv-clear" id="cd-lv-clear" hidden title="ล้างตัวกรองเลเวลมอนสเตอร์">✕</button>
          <span class="cd-lv-count" id="cd-lv-count">183 ใบ</span>
        </div>
        <div class="cd-slots-row">
          <div class="cd-slots" id="cd-slots">${slotPillsHtml}</div>
          <button type="button" class="cd-clear-sel-btn" id="cd-clear-sel-btn" hidden>✕ ล้างการ์ดที่เลือก</button>
        </div>
      </section>

      <div class="cd-override-banner" id="cd-override-banner" hidden>
        <span id="cd-override-banner-txt">🗺️ กำลังฟาร์มแมพการ์ดอยู่ 0 จอ</span>
        <button type="button" class="cd-override-clear-all" id="cd-override-clear-all">🔄 คืนแมพตาม Plan ทุกจอ</button>
      </div>

      <div class="cd-list" id="cd-list"></div>
      </div>

      <div class="cd-book-pane" id="cd-book-pane" hidden>
        <section class="cb-summary" id="cb-summary">
          <div class="cd-sum-box">
            <span>เปิดใช้งาน</span>
            <b id="cb-sum-enabled">0 / 0 จอ</b>
            <small id="cb-sum-online">ออนไลน์ 0 จอ</small>
          </div>
          <div class="cd-sum-box">
            <span>ซื้อเข้าสมุดแล้ว</span>
            <b id="cb-sum-bought">0 ใบ</b>
            <small>เฉพาะการ์ด 0 ดาวซื้อทันที</small>
          </div>
          <div class="cd-sum-box">
            <span>ยัดจากกระเป๋า</span>
            <b id="cb-sum-deposited">0 ใบ</b>
            <small>รวมทุกจอที่บันทึกไว้</small>
          </div>
          <div class="cd-sum-box">
            <span>ยอดใช้จ่ายรวม</span>
            <b id="cb-sum-spent">0 z</b>
            <small id="cb-sum-catalog">สมุดทั้งหมด — ใบ</small>
          </div>
        </section>

        <section class="cb-settings-card" id="cb-settings-card">
          <div class="cb-settings-head">
            <span class="cb-settings-title">⚙️ ตั้งค่ารวมระบบซื้อการ์ดยัดสมุด</span>
            <span class="cb-save-status" id="cb-save-status"></span>
          </div>

          <div class="cb-price-row">
            <label class="cb-field cb-field-wide" for="cb-max-price-m">
              <span class="cb-field-lbl">เพดานราคาสูงสุดต่อใบ (M Zeny)</span>
              <div class="cb-inp-unit-wrap">
                <input type="number" class="cb-inp" id="cb-max-price-m" step="0.1" min="0.01" max="500" value="1">
                <span class="cb-unit">M</span>
                <span class="cb-price-preview" id="cb-max-price-preview">= 1,000,000 z</span>
              </div>
            </label>
            <div class="cb-presets" id="cb-price-presets">
              ${CB_PRICE_PRESETS.map(v => `<button type="button" class="cb-preset-chip" data-cb-preset="${v}">${v}M</button>`).join('')}
            </div>
          </div>

          <div class="cb-secondary-row">
            <label class="cb-field" for="cb-reserve-zeny">
              <span class="cb-field-lbl">เหลือเงินติดตัวขั้นต่ำ (z)</span>
              <input type="number" class="cb-inp" id="cb-reserve-zeny" step="10000" min="0" value="200000">
            </label>
            <label class="cb-field" for="cb-cooldown-sec">
              <span class="cb-field-lbl">เว้นระยะซื้อ (วิ)</span>
              <input type="number" class="cb-inp" id="cb-cooldown-sec" step="1" min="5" max="3600" value="20">
            </label>
          </div>

          <div class="cb-filter-box" id="cb-filter-box">
            <div class="cb-filter-head">
              <span class="cb-field-lbl">🎯 โหมดเลือกการ์ดเข้าสมุด</span>
              <div class="cb-seg-group" id="cb-filter-mode-group" role="group" aria-label="โหมดเลือกการ์ดเข้าสมุด">
                <button type="button" class="cb-seg-btn on" data-cb-filter-mode="all">ยัดหมดทุกใบ</button>
                <button type="button" class="cb-seg-btn" data-cb-filter-mode="stats">เลือกเฉพาะ Stat</button>
              </div>
            </div>
            <div class="cb-stat-filter-wrap" id="cb-stat-filter-wrap" hidden>
              <div class="cb-stat-filter-bar">
                <span class="cb-stat-selected-txt" id="cb-stat-selected-txt">เลือกแล้ว 0 Stat</span>
                <button type="button" class="cb-link-clear" id="cb-clear-stats-btn">ล้างที่เลือก</button>
              </div>
              <div id="cb-stat-chips-host"></div>
              <div class="cb-stat-warn" id="cb-stat-warn" hidden>⚠️ กรุณาเลือก Stat อย่างน้อย 1 อย่าง (หากไม่เลือก บอทจะไม่ซื้อ/ไม่ยัดการ์ด)</div>
            </div>
          </div>

          <div class="cb-toggles-row">
            <label class="cb-check-pill">
              <input type="checkbox" id="cb-deposit-bag" checked>
              <span>ยัดการ์ด 0 ดาวที่มีในกระเป๋าก่อน</span>
            </label>
            <label class="cb-check-pill">
              <input type="checkbox" id="cb-include-night" checked>
              <span>รวมสมุดการ์ด Night</span>
            </label>
            <label class="cb-check-pill online-pill">
              <input type="checkbox" id="cb-online-only"${cbOnlineOnly ? ' checked' : ''}>
              <span>แสดงเฉพาะจอออนไลน์</span>
            </label>
          </div>

          <div class="cb-actions-row">
            <button type="button" class="cb-btn cb-btn-primary" id="cb-save-btn">💾 บันทึกตั้งค่า</button>
            <button type="button" class="cb-btn cb-btn-scan" id="cb-scan-all-btn">🔍 สแกนสมุดทุกจอ</button>
            <button type="button" class="cb-btn cb-btn-on" id="cb-enable-all-btn">✅ เปิดทุกจอ</button>
            <button type="button" class="cb-btn cb-btn-off" id="cb-disable-all-btn">⛔ ปิดทุกจอ</button>
          </div>
        </section>

        <div class="cb-filter-bar">
          <input type="text" class="cd-search-inp cb-search-inp" id="cb-search-inp" placeholder="🔍 ค้นหาจอ / ตัวละคร..." autocomplete="off">
          <span class="cb-client-count" id="cb-client-count">0 จอ</span>
        </div>

        <div class="cb-clients-list" id="cb-clients-list"></div>

        <section class="cb-history-section" id="cb-history-section">
          <button type="button" class="cb-history-head" id="cb-history-toggle">
            <span id="cb-history-title">📜 ประวัติการซื้อ &amp; ยัดล่าสุด (0)</span>
            <span id="cb-history-arrow">▼</span>
          </button>
          <div class="cb-history-list" id="cb-history-list"></div>
        </section>
      </div>

      <div class="cd-stone-book-pane" id="cd-stone-book-pane" hidden></div>
    `;

    const farmPanel = document.createElement('section');
    farmPanel.className = 'cd-farm-panel';
    farmPanel.id = 'cd-farm-panel';
    farmPanel.setAttribute('aria-hidden', 'true');
    farmPanel.setAttribute('aria-label', 'แผงเลือกจอและเปลี่ยนแมพฟาร์มการ์ด');
    farmPanel.innerHTML = `
      <div class="cd-fp-head">
        <div class="cd-fp-title" id="cd-fp-title"></div>
        <div class="cd-fp-actions-top">
          <button type="button" class="cd-fp-refresh-one" id="cd-fp-refresh-one" title="ดึงราคาและประวัติการขาย 24ชม./7วัน ของการ์ดที่เลือกจากเกมสดๆ">🔄 เช็คราคาใบที่เลือก</button>
          <button type="button" class="cd-fp-close" id="cd-fp-close" title="ซ่อนแผงเลือกจอ">✕</button>
        </div>
      </div>

      <div class="cd-fp-cards-list" id="cd-fp-cards-list"></div>

      <div class="cd-fp-screen-bar">
        <span id="cd-fp-screen-lbl">🖥️ เลือกจอที่จะนำมาเฉลี่ยฟาร์ม (Plan Script อัปสเตตัส/ซื้อยา/ฝากคลัง ยังทำงานปกติ):</span>
        <div class="cd-fp-qbtns">
          <button type="button" class="cd-fp-qbtn" id="cd-fp-q-online">✅ เฉพาะจอออนไลน์</button>
          <button type="button" class="cd-fp-qbtn" id="cd-fp-q-all">☑️ เลือกทุกจอ</button>
          <button type="button" class="cd-fp-qbtn" id="cd-fp-q-none">⬜ ล้างที่เลือก</button>
        </div>
      </div>

      <div class="cd-fp-clients" id="cd-fp-clients"></div>

      <div class="cd-fp-footer">
        <button type="button" class="cd-fp-go" id="cd-fp-go">🚀 สั่งจอที่เลือกไปฟาร์มแมพการ์ดทันที</button>
        <button type="button" class="cd-fp-clear" id="cd-fp-clear" title="ปลดล็อกแมพการ์ดของจอที่เลือก เพื่อให้กลับไปเดินตามแมพเลเวลของ Plan Script เดิม">🔄 คืนแมพตาม Plan เดิม</button>
      </div>
    `;

    document.body.appendChild(tab);
    document.body.appendChild(scrim);
    document.body.appendChild(drawer);
    document.body.appendChild(farmPanel);

    tab.addEventListener('click', () => toggleDrawer(true));
    scrim.addEventListener('click', () => toggleDrawer(false));
    document.getElementById('cd-close').addEventListener('click', () => toggleDrawer(false));

    document.getElementById('cd-top-farm-btn').addEventListener('click', () => {
      if (selectedCardIds.size === 0) {
        toast('ติ๊กเลือกการ์ดอย่างน้อย 1 ใบ (เลือกหลายใบเพื่อเฉลี่ยจอฟาร์มได้) แล้วกดปุ่มนี้อีกครั้ง', 'info');
        return;
      }
      ensureDefaultSelectedProfiles();
      farmPanelOpen = !farmPanelOpen;
      renderAll();
    });

    document.getElementById('cd-clear-sel-btn').addEventListener('click', () => {
      selectedCardIds.clear();
      farmPanelOpen = false;
      renderAll();
    });

    document.getElementById('cd-search-inp').addEventListener('input', e => {
      searchQuery = String(e.target.value || '').trim().toLowerCase();
      renderList();
    });

    document.getElementById('cd-sort-sel').addEventListener('change', e => {
      sortMode = e.target.value || 'velocity_desc';
      renderList();
    });

    const lvMinInp = document.getElementById('cd-lv-min');
    const lvMaxInp = document.getElementById('cd-lv-max');
    const lvClearBtn = document.getElementById('cd-lv-clear');
    const lvPresetsEl = document.getElementById('cd-lv-presets');

    function syncLvFilterStateFromInputs() {
      const rawMin = String((lvMinInp && lvMinInp.value) || '').trim();
      const rawMax = String((lvMaxInp && lvMaxInp.value) || '').trim();
      const nMin = rawMin !== '' ? Math.max(1, Math.floor(Number(rawMin))) : null;
      const nMax = rawMax !== '' ? Math.max(1, Math.floor(Number(rawMax))) : null;
      minMonsterLv = nMin !== null && Number.isFinite(nMin) ? nMin : null;
      maxMonsterLv = nMax !== null && Number.isFinite(nMax) ? nMax : null;
      syncLvFilterControlsUI();
      renderList();
    }

    function syncLvFilterControlsUI() {
      const hasLv = minMonsterLv !== null || maxMonsterLv !== null;
      if (lvClearBtn) lvClearBtn.hidden = !hasLv;
      if (lvMinInp) lvMinInp.classList.toggle('is-active', minMonsterLv !== null);
      if (lvMaxInp) lvMaxInp.classList.toggle('is-active', maxMonsterLv !== null);
      if (lvPresetsEl) {
        lvPresetsEl.querySelectorAll('.cd-lv-preset').forEach(btn => {
          const pMinRaw = btn.getAttribute('data-lv-min') || '';
          const pMaxRaw = btn.getAttribute('data-lv-max') || '';
          const pMin = pMinRaw !== '' ? Number(pMinRaw) : null;
          const pMax = pMaxRaw !== '' ? Number(pMaxRaw) : null;
          const matched = minMonsterLv === pMin && maxMonsterLv === pMax;
          btn.classList.toggle('on', matched);
        });
      }
    }

    if (lvMinInp) lvMinInp.addEventListener('input', syncLvFilterStateFromInputs);
    if (lvMaxInp) lvMaxInp.addEventListener('input', syncLvFilterStateFromInputs);

    if (lvPresetsEl) {
      lvPresetsEl.addEventListener('click', e => {
        const btn = e.target.closest('.cd-lv-preset');
        if (!btn) return;
        const pMinRaw = btn.getAttribute('data-lv-min') || '';
        const pMaxRaw = btn.getAttribute('data-lv-max') || '';
        const pMin = pMinRaw !== '' ? Number(pMinRaw) : null;
        const pMax = pMaxRaw !== '' ? Number(pMaxRaw) : null;
        if (minMonsterLv === pMin && maxMonsterLv === pMax) {
          minMonsterLv = null;
          maxMonsterLv = null;
          if (lvMinInp) lvMinInp.value = '';
          if (lvMaxInp) lvMaxInp.value = '';
        } else {
          minMonsterLv = pMin;
          maxMonsterLv = pMax;
          if (lvMinInp) lvMinInp.value = pMin !== null ? String(pMin) : '';
          if (lvMaxInp) lvMaxInp.value = pMax !== null ? String(pMax) : '';
        }
        syncLvFilterControlsUI();
        renderList();
      });
    }

    if (lvClearBtn) {
      lvClearBtn.addEventListener('click', () => {
        minMonsterLv = null;
        maxMonsterLv = null;
        if (lvMinInp) lvMinInp.value = '';
        if (lvMaxInp) lvMaxInp.value = '';
        syncLvFilterControlsUI();
        renderList();
      });
    }

    document.getElementById('cd-slots').addEventListener('click', e => {
      const btn = e.target.closest('[data-slot]');
      if (!btn) return;
      slotFilter = btn.getAttribute('data-slot') || 'all';
      document.querySelectorAll('#cd-slots .cd-slot-pill').forEach(el => {
        el.classList.toggle('on', el.getAttribute('data-slot') === slotFilter);
      });
      renderList();
    });

    document.getElementById('cd-scan-btn').addEventListener('click', () => triggerFullMarketScan());
    document.getElementById('cd-override-clear-all').addEventListener('click', () => clearAllOverrides());

    document.getElementById('cd-list').addEventListener('click', e => {
      const itemEl = e.target.closest('[data-card-id]');
      if (!itemEl) return;
      const cid = Number(itemEl.getAttribute('data-card-id'));
      if (!cid) return;
      const isCheckbox = Boolean(e.target.closest('.cd-card-check-wrap'));

      if (isCheckbox) {
        if (selectedCardIds.has(cid)) {
          selectedCardIds.delete(cid);
          if (selectedCardIds.size === 0) farmPanelOpen = false;
        } else {
          selectedCardIds.add(cid);
          ensureCardDefaultMap(cid);
          ensureDefaultSelectedProfiles();
          farmPanelOpen = true;
        }
      } else {
        // Clicking the card row itself:
        // If user already has multiple cards selected, toggle this card in the multi-select set
        if (selectedCardIds.size > 1 || (selectedCardIds.size === 1 && !selectedCardIds.has(cid) && farmPanelOpen)) {
          if (selectedCardIds.has(cid)) {
            selectedCardIds.delete(cid);
          } else {
            selectedCardIds.add(cid);
            ensureCardDefaultMap(cid);
          }
          ensureDefaultSelectedProfiles();
          farmPanelOpen = selectedCardIds.size > 0;
        } else {
          selectedCardIds.clear();
          selectedCardIds.add(cid);
          ensureCardDefaultMap(cid);
          ensureDefaultSelectedProfiles();
          farmPanelOpen = true;
        }
      }

      renderAll();

      // Background refresh if single card clicked and stale
      if (selectedCardIds.has(cid)) {
        const card = state.cards.find(c => Number(c.id) === cid);
        const m = (card && card.market) || {};
        const anyOnline = state.clients.some(isClientOnline);
        if (anyOnline && (!m.historyUpdatedAt || Date.now() - Number(m.historyUpdatedAt) > 5 * 60 * 1000)) {
          triggerSingleCardRefresh(cid, true);
        }
      }
    });

    document.getElementById('cd-fp-close').addEventListener('click', () => {
      farmPanelOpen = false;
      renderFarmPanel();
    });

    document.getElementById('cd-fp-cards-list').addEventListener('change', e => {
      const sel = e.target.closest('select[data-card-map]');
      if (!sel) return;
      const cid = Number(sel.getAttribute('data-card-map'));
      if (!cid) return;
      selectedCardMaps.set(cid, String(sel.value || '').trim());
      renderFarmPanel();
    });

    document.getElementById('cd-fp-cards-list').addEventListener('click', e => {
      const rmBtn = e.target.closest('button[data-rm-card]');
      if (!rmBtn) return;
      const cid = Number(rmBtn.getAttribute('data-rm-card'));
      selectedCardIds.delete(cid);
      if (selectedCardIds.size === 0) farmPanelOpen = false;
      renderAll();
    });

    document.getElementById('cd-fp-refresh-one').addEventListener('click', async () => {
      const firstId = Array.from(selectedCardIds)[0];
      if (firstId) await triggerSingleCardRefresh(firstId, false);
    });

    document.getElementById('cd-fp-q-online').addEventListener('click', () => {
      selectedProfileIds.clear();
      for (const c of state.clients) {
        if (isClientOnline(c)) selectedProfileIds.add(String(c.id));
      }
      if (selectedProfileIds.size === 0) {
        toast('⚠️ ขณะนี้ยังไม่มีจอที่ออนไลน์อยู่เลย', 'warning');
      } else {
        toast(`🟢 เลือกเฉพาะจอออนไลน์แล้ว ${selectedProfileIds.size} จอ`, 'info');
      }
      renderFarmPanel(true);
    });

    document.getElementById('cd-fp-q-all').addEventListener('click', () => {
      selectedProfileIds.clear();
      for (const c of state.clients) {
        selectedProfileIds.add(String(c.id));
      }
      renderFarmPanel();
    });

    document.getElementById('cd-fp-q-none').addEventListener('click', () => {
      selectedProfileIds.clear();
      renderFarmPanel();
    });

    document.getElementById('cd-fp-clients').addEventListener('change', e => {
      const groupCb = e.target.closest('input[data-group-check]');
      if (groupCb) {
        const gKey = String(groupCb.getAttribute('data-group-check') || '');
        const { partyGroups, soloClients } = buildClientPartyGrouping();
        let targetClients = [];
        if (gKey === 'solo') {
          targetClients = soloClients;
        } else {
          const found = partyGroups.find(g => g.key === gKey);
          if (found) targetClients = found.clients;
        }
        for (const cl of targetClients) {
          const pid = String(cl.id);
          if (groupCb.checked) selectedProfileIds.add(pid);
          else selectedProfileIds.delete(pid);
        }
        renderFarmPanel();
        return;
      }

      const cb = e.target.closest('input[data-prof-id]');
      if (!cb) return;
      const pid = String(cb.getAttribute('data-prof-id'));
      if (cb.checked) selectedProfileIds.add(pid);
      else selectedProfileIds.delete(pid);
      renderFarmPanel();
    });

    document.getElementById('cd-fp-clients').addEventListener('click', e => {
      const toggleAllBtn = e.target.closest('button[data-group-select-btn]');
      if (toggleAllBtn) {
        e.preventDefault();
        e.stopPropagation();
        const gKey = String(toggleAllBtn.getAttribute('data-group-select-btn') || '');
        const { partyGroups, soloClients } = buildClientPartyGrouping();
        const targetClients =
          gKey === 'solo' ? soloClients : (partyGroups.find(g => g.key === gKey) || { clients: [] }).clients;
        const allSelected =
          targetClients.length > 0 && targetClients.every(cl => selectedProfileIds.has(String(cl.id)));
        for (const cl of targetClients) {
          const pid = String(cl.id);
          if (allSelected) selectedProfileIds.delete(pid);
          else selectedProfileIds.add(pid);
        }
        renderFarmPanel();
        return;
      }

      const head = e.target.closest('.cd-fp-group-head[data-group-key]');
      if (head && !e.target.closest('.cd-fp-group-check-wrap') && !e.target.closest('button[data-group-select-btn]')) {
        const gKey = String(head.getAttribute('data-group-key') || '');
        if (!gKey) return;
        if (collapsedClientGroups.has(gKey)) collapsedClientGroups.delete(gKey);
        else collapsedClientGroups.add(gKey);
        renderFarmPanel();
      }
    });

    document.getElementById('cd-fp-go').addEventListener('click', () => applyFarmMapToSelected(false));
    document.getElementById('cd-fp-clear').addEventListener('click', () => applyFarmMapToSelected(true));

    // Mode switcher tabs
    document.getElementById('cd-mode-switcher').addEventListener('click', e => {
      const btn = e.target.closest('button[data-cd-tab]');
      if (!btn) return;
      switchActiveTab(btn.getAttribute('data-cd-tab') || 'market');
    });

    bindCardBookEvents();
    applyActiveTabUI();
  }

  function toggleDrawer(open) {
    isOpen = !!open;
    if (isOpen) {
      document.body.classList.remove('pt-open', 'pm-open', 'gd-open');
      document.body.classList.add('cd-open');
      if (typeof window.refreshPartyManagerData === 'function') {
        try { window.refreshPartyManagerData(); } catch (_) {}
      }
      applyActiveTabUI();
      if (activeTab === 'book') {
        if (window.StoneBookUI && typeof window.StoneBookUI.onDeactivate === 'function') {
          window.StoneBookUI.onDeactivate();
        }
        fetchCardBookData(false);
        startCardBookPoll();
        // Keep market data warm for badge without blocking
        fetchCardsData(true);
      } else if (activeTab === 'stone-book') {
        stopCardBookPoll();
        if (window.StoneBookUI && typeof window.StoneBookUI.onDrawerOpen === 'function') {
          window.StoneBookUI.onDrawerOpen();
        }
        if (window.StoneBookUI && typeof window.StoneBookUI.onActivate === 'function') {
          window.StoneBookUI.onActivate();
        }
        fetchCardsData(true);
        fetchCardBookData(true);
      } else {
        if (window.StoneBookUI && typeof window.StoneBookUI.onDeactivate === 'function') {
          window.StoneBookUI.onDeactivate();
        }
        fetchCardsData().then(() => {
          if (!scannedOnFirstOpen) {
            scannedOnFirstOpen = true;
            const anyOnline = state.clients.some(isClientOnline);
            const stale = !state.lastFullSweepAt || Date.now() - state.lastFullSweepAt > 10 * 60 * 1000;
            if (anyOnline && stale && !state.scanning) {
              triggerFullMarketScan(true);
            }
          }
        });
        fetchCardBookData(true);
      }
      if (activeTab !== 'stone-book' && window.StoneBookUI && typeof window.StoneBookUI.onDrawerOpen === 'function') {
        window.StoneBookUI.onDrawerOpen();
      }
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          if (isOpen && activeTab === 'market') fetchCardsData(true);
        }, 6000);
      }
    } else {
      document.body.classList.remove('cd-open', 'cd-fp-open');
      const fp = document.getElementById('cd-farm-panel');
      if (fp) {
        fp.classList.remove('is-open');
        fp.setAttribute('aria-hidden', 'true');
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      stopCardBookPoll();
      if (window.StoneBookUI && typeof window.StoneBookUI.onDrawerClose === 'function') {
        window.StoneBookUI.onDrawerClose();
      }
    }
  }

  async function fetchCardsData(isBackground = false) {
    try {
      const res = await fetch(API);
      const j = await res.json();
      if (!j || !j.success) return;
      state.cards = Array.isArray(j.cards) ? j.cards : [];
      state.clients = Array.isArray(j.clients) ? j.clients : [];
      state.parties = Array.isArray(j.parties) ? j.parties : [];
      state.overrides = j.overrides && typeof j.overrides === 'object' ? j.overrides : {};
      state.scanning = !!j.scanning;
      state.lastFullSweepAt = Number(j.lastFullSweepAt) || 0;
      if (!isOpen && isBackground) {
        renderSummaryAndBadge();
      } else {
        renderAll(!isBackground);
      }
    } catch (err) {
      console.warn('[CardMarket] fetch error:', err);
    }
  }

  async function triggerFullMarketScan(silent) {
    if (busyScan) return;
    busyScan = true;
    updateHeaderButtons();
    if (!silent) toast('กำลังสแกนราคาการ์ดทั้งหมดและซิงค์ฐานข้อมูลกลาง...', 'info');
    try {
      const res = await fetch(API + '/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ full: true })
      });
      const j = await res.json();
      await fetchCardsData();
      if (!silent) {
        if (j && j.success && j.result && j.result.ok) {
          toast(`อัปเดตราคาการ์ดสำเร็จ (${j.result.cardsFound || 0} ชนิดที่วางขายในตลาด)`, 'success');
        } else {
          toast((j && (j.error || (j.result && j.result.reason))) || 'ต้องมีจอเกมที่ออนไลน์ในโลกเกมอย่างน้อย 1 จอเพื่อสแกนตลาด', 'warning');
        }
      }
    } catch (e) {
      if (!silent) toast('สแกนราคาตลาดไม่สำเร็จ: ' + e.message, 'error');
    } finally {
      busyScan = false;
      updateHeaderButtons();
    }
  }

  async function triggerSingleCardRefresh(itemId, silent) {
    if (busyRefreshOne) return;
    busyRefreshOne = true;
    const btn = document.getElementById('cd-fp-refresh-one');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ กำลังเช็ค...';
    }
    try {
      const res = await fetch(API + '/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: Number(itemId) })
      });
      const j = await res.json();
      await fetchCardsData();
      if (!silent) {
        if (j && j.success) {
          toast('อัปเดตราคาและสถิติการขายของการ์ดใบนี้เรียบร้อยแล้ว', 'success');
        } else {
          toast((j && j.error) || 'ไม่สามารถดึงข้อมูลจากจอเกมได้ (ต้องมีจอออนไลน์ 1 จอ)', 'warning');
        }
      }
    } catch (e) {
      if (!silent) toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    } finally {
      busyRefreshOne = false;
      const b2 = document.getElementById('cd-fp-refresh-one');
      if (b2) {
        b2.disabled = false;
        b2.textContent = '🔄 เช็คราคาใบที่เลือก';
      }
    }
  }

  function updateHeaderButtons() {
    const scanBtn = document.getElementById('cd-scan-btn');
    if (scanBtn) {
      const working = busyScan || state.scanning;
      scanBtn.disabled = working;
      scanBtn.textContent = working ? '⏳ สแกน...' : '🔄 เช็คราคา';
    }

    const topFarmBtn = document.getElementById('cd-top-farm-btn');
    const clearSelBtn = document.getElementById('cd-clear-sel-btn');
    const selCount = selectedCardIds.size;
    if (topFarmBtn) {
      topFarmBtn.classList.toggle('has-sel', selCount > 0);
      topFarmBtn.textContent = selCount > 0 ? `🗺️ เปลี่ยนแมพฟาร์ม (${selCount} การ์ด)` : '🗺️ เปลี่ยนแมพฟาร์ม';
    }
    if (clearSelBtn) {
      clearSelBtn.hidden = selCount === 0;
      clearSelBtn.textContent = `✕ ล้างที่เลือก (${selCount})`;
    }
  }

  function getCardAveragePrice(c) {
    const m = (c && c.market) || {};
    if (Number(m.avgPrice) > 0) return Number(m.avgPrice);
    if (Number(m.medianPrice) > 0) return Number(m.medianPrice);
    if (Number(m.lastTradePrice) > 0) return Number(m.lastTradePrice);
    return 0;
  }

  function getCardEffectivePrice(c) {
    const m = (c && c.market) || {};
    if (Number(m.lowestPrice) > 0) return Number(m.lowestPrice);
    return getCardAveragePrice(c);
  }

  function getFarmingCountForCard(c) {
    const cardMaps = new Set((c.maps || []).map(m => m.map));
    let count = 0;
    for (const cl of state.clients) {
      const ov = String(cl.overrideFarmMap || '').trim();
      if (!ov) continue;
      if (Number(cl.overrideCardId) === Number(c.id)) {
        count++;
      } else if (!Number(cl.overrideCardId) && cardMaps.has(ov)) {
        count++;
      }
    }
    return count;
  }

  function renderAll(force = true) {
    updateHeaderButtons();
    renderSummaryAndBadge();
    renderList(force);
    renderFarmPanel(force);
  }

  function renderSummaryAndBadge() {
    const totalCards = state.cards.length || 183;
    const listedCards = state.cards.filter(c => c.market && Number(c.market.lowestPrice) > 0).length;
    const pricedOrHistoryCards = state.cards.filter(
      c => c.market && (Number(c.market.lowestPrice) > 0 || getCardAveragePrice(c) > 0 || Number(c.market.soldQty7d) > 0)
    ).length;

    let latestUpdate = state.lastFullSweepAt || 0;
    let topVelCard = null;
    let topAvgCard = null;
    for (const c of state.cards) {
      const m = c.market || {};
      if (Number(m.updatedAt) > latestUpdate) latestUpdate = Number(m.updatedAt);
      const vel = Number(m.avgSoldPerHour) || 0;
      const sold24 = Number(m.soldQty24h) || 0;
      const sold7 = Number(m.soldQty7d) || 0;
      const avgP = getCardAveragePrice(c);
      if (vel > 0 || sold24 > 0 || sold7 > 0) {
        if (
          !topVelCard ||
          vel > (Number(topVelCard.market.avgSoldPerHour) || 0) ||
          (vel === (Number(topVelCard.market.avgSoldPerHour) || 0) && sold7 > (Number(topVelCard.market.soldQty7d) || 0))
        ) {
          topVelCard = c;
        }
      }
      if (avgP > 0 && (!topAvgCard || avgP > getCardAveragePrice(topAvgCard))) {
        topAvgCard = c;
      }
    }

    const farmingClients = state.clients.filter(c => String(c.overrideFarmMap || '').trim());

    const elListed = document.getElementById('cd-sum-listed');
    const elUpdated = document.getElementById('cd-sum-updated');
    const elTopCard = document.getElementById('cd-sum-top-card');
    const elTopVel = document.getElementById('cd-sum-top-vel');
    const elTopAvgCard = document.getElementById('cd-sum-top-avg-card');
    const elTopAvgVal = document.getElementById('cd-sum-top-avg-val');
    const elFarming = document.getElementById('cd-sum-farming');
    const elFarmingSub = document.getElementById('cd-sum-farming-sub');

    if (elListed) elListed.textContent = `${listedCards} / ${totalCards} ใบ`;
    if (elUpdated) {
      elUpdated.textContent = latestUpdate
        ? `ซิงค์ล่าสุด ${relTime(latestUpdate)} (มีข้อมูล ${pricedOrHistoryCards} ใบ)`
        : 'กด "เช็คราคา" เพื่อดึงราคาล่าสุด';
    }

    if (topVelCard) {
      const m = topVelCard.market || {};
      const topAvg = getCardAveragePrice(topVelCard);
      if (elTopCard) elTopCard.textContent = topVelCard.name.replace(/ Card$/i, '');
      if (elTopVel) {
        elTopVel.textContent = `⚡ ${Number(m.avgSoldPerHour || 0).toFixed(2)} ใบ/ชม.${topAvg > 0 ? ` · เฉลี่ย ${fmt(topAvg)} z` : ` (${m.soldQty24h || 0}/วัน)`}`;
      }
    } else {
      if (elTopCard) elTopCard.textContent = 'ยังไม่มีประวัติขาย';
      if (elTopVel) elTopVel.textContent = 'คลิกการ์ดหรือกดเช็คราคา';
    }

    if (topAvgCard) {
      const m = topAvgCard.market || {};
      const topAvg = getCardAveragePrice(topAvgCard);
      const sold = Number(m.soldQty24h) || Number(m.soldQty7d) || 0;
      if (elTopAvgCard) elTopAvgCard.textContent = topAvgCard.name.replace(/ Card$/i, '');
      if (elTopAvgVal) {
        elTopAvgVal.textContent = `💰 เฉลี่ย ${fmt(topAvg)} z${sold > 0 ? ` (${sold} ใบ)` : ''}`;
      }
    } else {
      if (elTopAvgCard) elTopAvgCard.textContent = 'ยังไม่มีข้อมูล';
      if (elTopAvgVal) elTopAvgVal.textContent = 'ราคาเฉลี่ย — z';
    }

    if (elFarming) elFarming.textContent = `${farmingClients.length} จอ`;
    if (elFarmingSub) {
      if (farmingClients.length > 0) {
        const maps = Array.from(new Set(farmingClients.map(c => formatMapWithLevel(c.overrideFarmMap))));
        elFarmingSub.textContent = `แมพ: ${maps.join(', ')}`;
      } else {
        elFarmingSub.textContent = 'ติ๊กเลือกการ์ดเพื่อเฉลี่ยจอไปฟาร์ม';
      }
    }

    const banner = document.getElementById('cd-override-banner');
    const bannerTxt = document.getElementById('cd-override-banner-txt');
    if (banner && bannerTxt) {
      if (farmingClients.length > 0) {
        banner.hidden = false;
        const maps = Array.from(new Set(farmingClients.map(c => formatMapWithLevel(c.overrideFarmMap))));
        bannerTxt.textContent = `🗺️ กำลังฟาร์มแมพการ์ด ${farmingClients.length} จอ (${maps.join(', ')}) · เปลี่ยนแมพอื่นหรือเข้าตี้ได้ตามปกติ`;
      } else {
        banner.hidden = true;
      }
    }

    updateFloatingTabBadge(farmingClients.length, listedCards);
  }

  function updateFloatingTabBadge(farmCountOverride, listedCountOverride) {
    const badge = document.getElementById('cd-tab-badge');
    if (!badge) return;
    const farmingCount = farmCountOverride != null
      ? farmCountOverride
      : state.clients.filter(c => String(c.overrideFarmMap || '').trim()).length;
    const listedCards = listedCountOverride != null
      ? listedCountOverride
      : state.cards.filter(c => c.market && Number(c.market.lowestPrice) > 0).length;
    const cbEnabled = Number((cbState.summary || {}).enabledCount) || 0;
    const sbSum = window.StoneBookUI && typeof window.StoneBookUI.getBadgeSummary === 'function'
      ? window.StoneBookUI.getBadgeSummary()
      : { enabledCount: 0, readyCount: 0 };
    const sbEnabled = Number(sbSum.enabledCount) || 0;
    const totalBookEnabled = cbEnabled + sbEnabled;

    const tipParts = [];
    if (farmingCount > 0) tipParts.push(`ฟาร์มแมพการ์ด ${farmingCount} จอ`);
    if (cbEnabled > 0) tipParts.push(`ซื้อการ์ดยัดสมุด ${cbEnabled} จอ`);
    if (sbEnabled > 0) tipParts.push(`ซื้อศิลายัดสมุด ${sbEnabled} จอ`);
    if (listedCards > 0) tipParts.push(`การ์ดวางขาย ${listedCards} ชนิด`);

    if (farmingCount > 0) {
      badge.className = 'cd-tab-badge has-farm';
      badge.textContent = `${farmingCount}`;
    } else if (totalBookEnabled > 0) {
      badge.className = 'cd-tab-badge has-book';
      badge.textContent = `${totalBookEnabled}`;
    } else if (listedCards > 0) {
      badge.className = 'cd-tab-badge';
      badge.textContent = `${listedCards}`;
    } else {
      badge.className = 'cd-tab-badge';
      badge.textContent = '';
    }
    badge.title = tipParts.join(' · ');
  }

  function renderList(force = true) {
    const listEl = document.getElementById('cd-list');
    if (!listEl) return;
    if (!force && window.PmUiGuard && window.PmUiGuard.deferIfInteracting('cd-list', listEl, () => renderList(false))) {
      return;
    }

    let filtered = state.cards.slice();

    if (slotFilter === 'listed') {
      filtered = filtered.filter(c => c.market && Number(c.market.lowestPrice) > 0);
    } else if (slotFilter !== 'all') {
      filtered = filtered.filter(c => String(c.cardSlot || '').toLowerCase() === slotFilter.toLowerCase());
    }

    if (searchQuery) {
      filtered = filtered.filter(c => {
        const hay = [
          c.name,
          c.cardSlot,
          ...(c.specials || []),
          c.album || '',
          ...(c.monsters || []).map(m => `${m.name} lv.${m.level || ''} lv${m.level || ''}`),
          ...(c.maps || []).map(m => `${m.map} ${m.mapLevel || getMapLevelLabel(m.map, m.monsterLevel)}`)
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(searchQuery);
      });
    }

    const hasMinLv = minMonsterLv !== null && Number.isFinite(minMonsterLv) && minMonsterLv > 0;
    const hasMaxLv = maxMonsterLv !== null && Number.isFinite(maxMonsterLv) && maxMonsterLv > 0;
    const effMinLv = hasMinLv && hasMaxLv ? Math.min(minMonsterLv, maxMonsterLv) : hasMinLv ? minMonsterLv : null;
    const effMaxLv = hasMinLv && hasMaxLv ? Math.max(minMonsterLv, maxMonsterLv) : hasMaxLv ? maxMonsterLv : null;

    if (effMinLv !== null || effMaxLv !== null) {
      filtered = filtered.filter(c => {
        const lvs = getCardMonsterLevels(c);
        if (lvs.length === 0) return false;
        return lvs.some(lv => (effMinLv === null || lv >= effMinLv) && (effMaxLv === null || lv <= effMaxLv));
      });
    }

    const lvCountEl = document.getElementById('cd-lv-count');
    if (lvCountEl) {
      const total = state.cards.length || 183;
      const isFiltered = filtered.length !== total || slotFilter !== 'all' || Boolean(searchQuery) || effMinLv !== null || effMaxLv !== null;
      lvCountEl.textContent = isFiltered ? `${filtered.length} / ${total} ใบ` : `${total} ใบ`;
      lvCountEl.classList.toggle('is-filtered', isFiltered);
    }

    filtered.sort((a, b) => {
      const ma = a.market || {};
      const mb = b.market || {};
      const pa = getCardEffectivePrice(a);
      const pb = getCardEffectivePrice(b);
      const avgA = getCardAveragePrice(a);
      const avgB = getCardAveragePrice(b);

      if (sortMode === 'avg_price_desc') {
        if (avgA > 0 && avgB > 0 && avgB !== avgA) return avgB - avgA;
        if (avgA > 0) return -1;
        if (avgB > 0) return 1;
        return a.name.localeCompare(b.name);
      }
      if (sortMode === 'avg_price_asc') {
        if (avgA > 0 && avgB > 0 && avgA !== avgB) return avgA - avgB;
        if (avgA > 0) return -1;
        if (avgB > 0) return 1;
        return a.name.localeCompare(b.name);
      }
      if (sortMode === 'price_asc') {
        if (pa > 0 && pb > 0) return pa - pb;
        if (pa > 0) return -1;
        if (pb > 0) return 1;
        return a.name.localeCompare(b.name);
      }
      if (sortMode === 'price_desc') {
        if (pa > 0 && pb > 0) return pb - pa;
        if (pa > 0) return -1;
        if (pb > 0) return 1;
        return a.name.localeCompare(b.name);
      }
      if (sortMode === 'listings_desc') {
        const la = Number(ma.activeQty || ma.activeListings || 0);
        const lb = Number(mb.activeQty || mb.activeListings || 0);
        if (lb !== la) return lb - la;
        return (pb || 0) - (pa || 0);
      }
      if (sortMode === 'lv_asc') {
        const lvsA = getCardMonsterLevels(a);
        const lvsB = getCardMonsterLevels(b);
        const lva = lvsA.length ? Math.min(...lvsA) : 999;
        const lvb = lvsB.length ? Math.min(...lvsB) : 999;
        if (lva !== lvb) return lva - lvb;
        return a.name.localeCompare(b.name);
      }
      if (sortMode === 'lv_desc') {
        const lvsA = getCardMonsterLevels(a);
        const lvsB = getCardMonsterLevels(b);
        const lva = lvsA.length ? Math.max(...lvsA) : 0;
        const lvb = lvsB.length ? Math.max(...lvsB) : 0;
        if (lvb !== lva) return lvb - lva;
        return a.name.localeCompare(b.name);
      }
      if (sortMode === 'name_asc') {
        return a.name.localeCompare(b.name);
      }
      const va = Number(ma.avgSoldPerHour) || 0;
      const vb = Number(mb.avgSoldPerHour) || 0;
      if (vb !== va) return vb - va;
      const s7a = Number(ma.soldQty7d) || 0;
      const s7b = Number(mb.soldQty7d) || 0;
      if (s7b !== s7a) return s7b - s7a;
      if (pa > 0 && pb > 0) return pa - pb;
      if (pa > 0) return -1;
      if (pb > 0) return 1;
      return a.name.localeCompare(b.name);
    });

    if (filtered.length === 0) {
      const emptyHtml = `<div style="text-align:center;color:#64748b;padding:34px 16px;font-size:12.5px;">ไม่พบการ์ดที่ตรงกับเงื่อนไขการค้นหา</div>`;
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, emptyHtml);
      else listEl.innerHTML = emptyHtml;
      return;
    }

    const html = filtered
      .map(c => {
        const m = c.market || {};
        const lowest = Number(m.lowestPrice) || 0;
        const avgPrice = getCardAveragePrice(c);
        const median = Number(m.medianPrice) || 0;
        const minTrade = Number(m.minTradePrice) || 0;
        const maxTrade = Number(m.maxTradePrice) || 0;
        const lastTrade = Number(m.lastTradePrice) || 0;
        const activeQty = Number(m.activeQty || m.activeListings || 0);
        const vel = Number(m.avgSoldPerHour) || 0;
        const sold24 = Number(m.soldQty24h) || 0;
        const sold7 = Number(m.soldQty7d) || 0;
        const farmingCount = getFarmingCountForCard(c);
        const isSelected = selectedCardIds.has(Number(c.id));

        const fxText = (c.specials || []).join(' · ') || 'ไม่มีคำอธิบาย';
        const monText =
          (c.monsters || []).map(mo => `${mo.name} (Lv.${mo.level})`).join(', ') || 'ไม่ระบุมอนสเตอร์';
        const mapsHtml =
          (c.maps || []).length > 0
            ? c.maps
                .map(mp => {
                  const lvLabel = mp.mapLevel || getMapLevelLabel(mp.map, mp.monsterLevel);
                  return `<span class="cd-map-chip">🗺️ ${esc(mp.map)}${lvLabel ? ` <em class="cd-map-lv">${esc(lvLabel)}</em>` : ''} (${mp.count})</span>`;
                })
                .join(' ')
            : `<span style="color:#64748b;">ไม่มีแมพเกิดประจำ</span>`;

        let marketListingHtml = '';
        if (lowest > 0) {
          marketListingHtml = `
            <div class="cd-mkt-row" title="ราคาต่ำสุดที่วางขายในตลาดกลางตอนนี้ (มีวางขาย ${activeQty} ใบ)">
              <span class="cd-mkt-lbl">วางขายต่ำสุด</span>
              <span class="cd-price-val">${fmt(lowest)} z</span>
              <span class="cd-mkt-qty">(${activeQty} ใบ)</span>
            </div>
          `;
        } else {
          marketListingHtml = `
            <div class="cd-mkt-row" title="ขณะนี้ไม่มีผู้เล่นวางขายการ์ดใบนี้ในตลาดกลาง">
              <span class="cd-price-val no-listing">ไม่มีวางขายในตลาด</span>
              ${lastTrade > 0 ? `<span class="cd-mkt-last">· ล่าสุด ${fmt(lastTrade)} z</span>` : ''}
            </div>
          `;
        }

        const avgTooltipParts = [];
        if (avgPrice > 0) {
          avgTooltipParts.push(`ราคาขายเฉลี่ย: ${fmt(avgPrice)} z`);
          if (median > 0 && median !== avgPrice) avgTooltipParts.push(`ราคากลาง: ${fmt(median)} z`);
          if (minTrade > 0 && maxTrade > 0) avgTooltipParts.push(`ช่วงราคาขาย: ${fmt(minTrade)} – ${fmt(maxTrade)} z`);
          if (lastTrade > 0) avgTooltipParts.push(`ขายออกล่าสุด: ${fmt(lastTrade)} z`);
        } else {
          avgTooltipParts.push('ยังไม่มีประวัติราคาซื้อขายในช่วง 24 ชม. / 7 วันที่ผ่านมา');
        }
        const avgBadgeHtml =
          avgPrice > 0
            ? `<div class="cd-avg-badge" title="${esc(avgTooltipParts.join(' | '))}">
                 <span class="cd-avg-lbl">💰 ราคาเฉลี่ย</span>
                 <b class="cd-avg-val">${fmt(avgPrice)} z</b>
               </div>`
            : `<div class="cd-avg-badge zero" title="${esc(avgTooltipParts.join(' | '))}">
                 <span class="cd-avg-lbl">💰 ราคาเฉลี่ย</span>
                 <b class="cd-avg-val">—</b>
               </div>`;

        let velClass = 'cd-vel-badge zero';
        let velText = '⚡ 0 ใบ/ชม.';
        if (vel > 0 || sold24 > 0) {
          velClass = vel >= 0.25 || sold24 >= 5 ? 'cd-vel-badge hot' : 'cd-vel-badge';
          velText = `⚡ ${vel.toFixed(2)} ใบ/ชม. (${sold24}/วัน)`;
        } else if (sold7 > 0) {
          velClass = 'cd-vel-badge';
          velText = `📊 ${(sold7 / 168).toFixed(2)} ใบ/ชม. (${sold7}/7วัน)`;
        }

        return `
          <div class="cd-card-item${isSelected ? ' selected' : ''}${farmingCount > 0 ? ' farming' : ''}" data-card-id="${c.id}">
            <div class="cd-card-check-wrap" title="ติ๊กเลือกการ์ดนี้เพื่อนำไปเฉลี่ยจอฟาร์มร่วมกับการ์ดใบอื่น">
              <input type="checkbox" class="cd-card-check" ${isSelected ? 'checked' : ''} tabindex="-1">
            </div>
            <div class="cd-card-icon-wrap">
              ${c.icon ? `<img src="${esc(c.icon)}" alt="" loading="lazy">` : '🃏'}
              <span class="cd-slot-tag">${esc(c.cardSlot || 'Card')}</span>
            </div>
            <div class="cd-card-main">
              <div class="cd-card-title-row">
                <span class="cd-card-name">${esc(c.name)}</span>
                ${farmingCount > 0 ? `<span class="cd-farm-pill">🎯 กำลังฟาร์ม ${farmingCount} จอ</span>` : ''}
              </div>
              <div class="cd-card-fx" title="${esc(fxText)}${c.album ? ' | สมุด: ' + esc(c.album) : ''}">
                ✨ ${esc(fxText)}${c.album ? ` <span style="color:#a78bfa;">(สมุด: ${esc(c.album)})</span>` : ''}
              </div>
              <div class="cd-card-drop">
                <span>👾 <b>${esc(monText)}</b></span>
                ${mapsHtml}
              </div>
            </div>
            <div class="cd-card-metrics">
              ${marketListingHtml}
              ${avgBadgeHtml}
              <div class="${velClass}" title="ความถี่การขายออกในตลาดกลาง (24 ชั่วโมงล่าสุดขายออก ${sold24} ใบ / 7 วันล่าสุดขายออก ${sold7} ใบ)">
                ${esc(velText)}
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, html);
    else listEl.innerHTML = html;
  }

  function renderFarmPanel(force = true) {
    const panel = document.getElementById('cd-farm-panel');
    if (!panel) return;
    const shouldShow = Boolean(isOpen && activeTab === 'market' && farmPanelOpen && selectedCardIds.size > 0);
    panel.classList.toggle('is-open', shouldShow);
    panel.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
    document.body.classList.toggle('cd-fp-open', shouldShow);
    if (!shouldShow) return;

    const { buckets, byProfileId } = computeScreenDistribution();
    const M = buckets.length;
    const N = selectedProfileIds.size;

    const titleEl = document.getElementById('cd-fp-title');
    if (titleEl) {
      let titleHtml = '';
      if (M === 1) {
        const card = buckets[0].card;
        const m = card.market || {};
        const lowest = Number(m.lowestPrice) || 0;
        const avgPrice = getCardAveragePrice(card);
        const vel = Number(m.avgSoldPerHour) || 0;
        const priceStr = lowest > 0 ? `วางขายต่ำสุด ${fmt(lowest)} z` : 'ไม่มีวางขาย';
        const avgStr = avgPrice > 0 ? `💰 ราคาเฉลี่ย ${fmt(avgPrice)} z` : 'ราคาเฉลี่ย —';
        titleHtml = `
          ${card.icon ? `<img src="${esc(card.icon)}" alt="">` : '🃏'}
          <div>
            <b>${esc(card.name)}</b>
            <small>${esc(priceStr)} · <span style="color:#fde047;font-weight:700;">${esc(avgStr)}</span> · ⚡ เฉลี่ย ${vel.toFixed(2)} ใบ/ชม. · <span style="color:#34d399;font-weight:700;">🏷️ Auto-Sell (≥1 ใบ)</span></small>
          </div>
        `;
      } else {
        titleHtml = `
          <span style="font-size:20px;">⚖️</span>
          <div>
            <b>เลือก ${M} การ์ด — เฉลี่ยกระจาย ${N} จอไปฟาร์มอัตโนมัติ</b>
            <small>แบ่งจอไปฟาร์มเท่าๆ กัน + <span style="color:#34d399;font-weight:700;">🏷️ เพิ่มการ์ดประจำแมพเข้า Auto-Sell (≥1 ใบ ขายทันที) ให้ทุกจออัตโนมัติ</span></small>
          </div>
        `;
      }
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(titleEl, titleHtml);
      else titleEl.innerHTML = titleHtml;
    }

    const cardsListEl = document.getElementById('cd-fp-cards-list');
    if (cardsListEl) {
      // Reconcile .cd-fp-card-row in-place so <select class="cd-fp-map-sel"> never closes on 6s poll
      const existingRows = new Map();
      Array.from(cardsListEl.children).forEach(ch => {
        if (ch.dataset && ch.dataset.cardRow) existingRows.set(ch.dataset.cardRow, ch);
      });
      const desiredNodes = [];
      buckets.forEach(b => {
        const c = b.card;
        const rowKey = String(c.id);
        const cardMaps = Array.isArray(c.maps) ? c.maps : [];
        const mapOptDefs = cardMaps.length > 0
          ? cardMaps.map(mp => {
              const lvLabel = mp.mapLevel || getMapLevelLabel(mp.map, mp.monsterLevel);
              return {
                value: String(mp.map),
                text: `🗺️ ${mp.map}${lvLabel ? ' ' + lvLabel : ''} (${mp.count} ตัว)`
              };
            })
          : [{ value: '', text: '— ไม่มีแมพมอนสเตอร์ประจำ —' }];

        const namesPreview =
          b.clientNames.length > 0
            ? ` (${b.clientNames.slice(0, 3).join(', ')}${b.clientNames.length > 3 ? '…' : ''})`
            : '';

        let rowEl = existingRows.get(rowKey);
        if (!rowEl) {
          rowEl = document.createElement('div');
          rowEl.className = 'cd-fp-card-row';
          rowEl.dataset.cardRow = rowKey;
          rowEl.innerHTML = `
            <div class="cd-fp-cr-name"></div>
            <select class="cd-fp-map-sel" data-card-map="${esc(rowKey)}"></select>
            <span class="cd-fp-cr-quota"></span>
            <button type="button" class="cd-fp-cr-rm" data-rm-card="${esc(rowKey)}" title="เอาการ์ดใบนี้ออกจากที่เลือก">✕</button>
          `;
        }

        const nameEl = rowEl.querySelector('.cd-fp-cr-name');
        if (nameEl) {
          nameEl.title = c.name || '';
          const nameHtml = `${c.icon ? `<img src="${esc(c.icon)}" alt="">` : '🃏'}<span>${esc((c.name || '').replace(/ Card$/i, ''))}</span>`;
          if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(nameEl, nameHtml);
          else nameEl.innerHTML = nameHtml;
        }

        const selEl = rowEl.querySelector('.cd-fp-map-sel');
        if (selEl) {
          if (window.PmUiGuard) {
            window.PmUiGuard.syncSelect(selEl, mapOptDefs, b.mapName || '', cardMaps.length === 0);
          } else if (document.activeElement !== selEl) {
            selEl.disabled = cardMaps.length === 0;
            selEl.innerHTML = mapOptDefs.map(o => `<option value="${esc(o.value)}"${o.value === (b.mapName || '') ? ' selected' : ''}>${esc(o.text)}</option>`).join('');
          }
        }

        const quotaEl = rowEl.querySelector('.cd-fp-cr-quota');
        if (quotaEl) {
          quotaEl.title = `จอที่ถูกแบ่งให้การ์ดใบนี้: ${b.clientNames.join(', ') || 'ยังไม่ได้เลือกจอ'}`;
          quotaEl.textContent = `🎯 แบ่ง ${b.profileIds.length} จอ${namesPreview}`;
        }

        desiredNodes.push(rowEl);
      });

      const anySelectBusy = desiredNodes.some(n => {
        const s = n.querySelector('.cd-fp-map-sel');
        return s && window.PmUiGuard && window.PmUiGuard.isSelectBusy(s);
      });
      if (!anySelectBusy) {
        let sameOrder = cardsListEl.children.length === desiredNodes.length;
        if (sameOrder) {
          for (let i = 0; i < desiredNodes.length; i++) {
            if (cardsListEl.children[i] !== desiredNodes[i]) {
              sameOrder = false;
              break;
            }
          }
        }
        if (!sameOrder) cardsListEl.replaceChildren(...desiredNodes);
      }
    }

    const onlineQBtn = document.getElementById('cd-fp-q-online');
    if (onlineQBtn) {
      const onlineTotal = state.clients.filter(isClientOnline).length;
      onlineQBtn.textContent = `✅ เฉพาะจอออนไลน์ (${onlineTotal})`;
    }
    const allQBtn = document.getElementById('cd-fp-q-all');
    if (allQBtn) {
      allQBtn.textContent = `☑️ เลือกทุกจอ (${state.clients.length})`;
    }

    const clientsBox = document.getElementById('cd-fp-clients');
    if (clientsBox && (force || !(window.PmUiGuard && window.PmUiGuard.deferIfInteracting('cd-fp-clients', clientsBox, () => renderFarmPanel(false))))) {
      if (!state.clients || state.clients.length === 0) {
        clientsBox.classList.remove('is-grouped');
        clientsBox.innerHTML = `<div style="color:#64748b;font-size:11.5px;padding:8px;">ยังไม่มีโปรไฟล์ในระบบ</div>`;
      } else {
        const { hasParties, partyGroups, soloClients, roleMap } = buildClientPartyGrouping();

        const renderClientCard = cl => {
          const pid = String(cl.id);
          const checked = selectedProfileIds.has(pid);
          const clOnline = isClientOnline(cl);
          const dispName = cl.charName ? `${cl.charName} (${cl.name})` : cl.name;
          const lvStr = cl.level ? `Lv.${cl.level}` : '';
          const curMap = cl.currentMap ? formatMapWithLevel(cl.currentMap) : (clOnline ? 'ในเมือง/กำลังโหลด' : 'ออฟไลน์');
          const ovMap = String(cl.overrideFarmMap || '').trim();
          const assigned = byProfileId.get(pid);
          const autoSellCards = Array.isArray(cl.autoSellCards) ? cl.autoSellCards : [];
          const roleInfo = roleMap.get(pid);
          let roleChipHtml = '';
          if (roleInfo) {
            if (roleInfo.isLeader && roleInfo.isAnchorPriest) {
              roleChipHtml = `<span class="cd-fp-role-chip role-priest-leader">👑✨ หัวตี้·พระ #${roleInfo.partyIndex}</span>`;
            } else if (roleInfo.isLeader) {
              roleChipHtml = `<span class="cd-fp-role-chip role-leader">👑 หัวตี้ #${roleInfo.partyIndex}</span>`;
            } else if (roleInfo.isAnchorPriest) {
              roleChipHtml = `<span class="cd-fp-role-chip role-priest">✨ พระหลัก #${roleInfo.partyIndex}</span>`;
            } else {
              roleChipHtml = `<span class="cd-fp-role-chip role-member">👥 ตี้ #${roleInfo.partyIndex}</span>`;
            }
          }

          return `
            <label class="cd-fp-client${checked ? ' checked' : ''}">
              <input type="checkbox" data-prof-id="${esc(pid)}"${checked ? ' checked' : ''}>
              <span class="cd-fp-dot${clOnline ? ' on' : ''}"></span>
              <div class="cd-fp-cinfo">
                <div class="cd-fp-cname-row">
                  <span class="cd-fp-cname">${esc(dispName)} <small style="color:#94a3b8;font-weight:500;">${esc(lvStr)}</small></span>
                  ${roleChipHtml}
                </div>
                <div class="cd-fp-cmap">
                  📍 ${esc(curMap)}
                  ${ovMap ? ` · <b>🗺️ เป้าหมายการ์ด: ${esc(formatMapWithLevel(ovMap))}</b>` : ''}
                </div>
                ${
                  autoSellCards.length > 0
                    ? `<div style="font-size:10px;color:#34d399;margin-top:2px;">🏷️ Auto-Sell (≥1): ${esc(autoSellCards.join(', '))}</div>`
                    : ''
                }
                ${
                  assigned && assigned.mapName
                    ? `<div class="cd-fp-cassign">➡️ จะไป: ${esc(formatMapWithLevel(assigned.mapName))} (${esc(assigned.card.name.replace(/ Card$/i, ''))} · Auto-Sell ≥1)</div>`
                    : ''
                }
              </div>
            </label>
          `;
        };

        if (hasParties) {
          clientsBox.classList.add('is-grouped');
          const partySectionsHtml = partyGroups
            .map(g => {
              const isCollapsed = collapsedClientGroups.has(g.key);
              const allChecked = g.clients.length > 0 && g.selectedCount === g.clients.length;
              return `
                <section class="cd-fp-group is-party-group${isCollapsed ? ' is-collapsed' : ''}">
                  <header class="cd-fp-group-head" data-group-key="${esc(g.key)}">
                    <div class="cd-fp-gh-left">
                      <button type="button" class="cd-fp-collapse-btn" title="${isCollapsed ? 'คลิกเพื่อขยายดูจอในตี้นี้' : 'คลิกเพื่อพับเก็บจอในตี้นี้'}">${isCollapsed ? '▶' : '▼'}</button>
                      <label class="cd-fp-group-check-wrap" title="ติ๊กเลือก/ยกเลิกเลือกทุกจอในปาร์ตี้ #${g.partyIndex}">
                        <input type="checkbox" class="cd-fp-group-check" data-group-check="${esc(g.key)}"${allChecked ? ' checked' : ''}>
                      </label>
                      <span class="cd-fp-group-badge party">👑 ปาร์ตี้ #${g.partyIndex}</span>
                      <div class="cd-fp-gh-titles">
                        <div class="cd-fp-gh-main">
                          <span>หัวตี้: <b>${esc(g.leaderName)}</b></span>
                          ${
                            g.priestName
                              ? `<span class="cd-fp-priest-pill">✨ พระหลัก: <b>${esc(g.priestName)}</b></span>`
                              : `<span class="cd-fp-no-priest-pill">ไม่มีพระในตี้</span>`
                          }
                        </div>
                        <div class="cd-fp-gh-meta">
                          <span class="cd-fp-meta-chip">👥 สมาชิก <b>${g.clients.length}</b>/${g.max} · ออนไลน์ <b>${g.onlineCount}</b></span>
                          <span class="cd-fp-meta-chip map">📍 ${esc(g.mapLabel)}</span>
                        </div>
                      </div>
                    </div>
                    <div class="cd-fp-gh-right">
                      <button type="button" class="cd-fp-group-sel-btn${allChecked ? ' all-on' : g.selectedCount > 0 ? ' some-on' : ''}" data-group-select-btn="${esc(g.key)}" title="คลิกเพื่อเลือกหรือยกเลิกทั้งปาร์ตี้ #${g.partyIndex}">
                        ${allChecked ? '✅ เลือกทั้งตี้แล้ว' : '☑️ เลือกทั้งตี้'} (${g.selectedCount}/${g.clients.length})
                      </button>
                    </div>
                  </header>
                  ${
                    isCollapsed
                      ? ''
                      : `<div class="cd-fp-group-grid">${g.clients.map(renderClientCard).join('')}</div>`
                  }
                </section>
              `;
            })
            .join('');

          const soloKey = 'solo';
          const soloCollapsed = collapsedClientGroups.has(soloKey);
          const soloOnline = soloClients.filter(isClientOnline).length;
          const soloSelected = soloClients.filter(c => selectedProfileIds.has(String(c.id))).length;
          const soloAllChecked = soloClients.length > 0 && soloSelected === soloClients.length;

          const soloSectionHtml = `
            <section class="cd-fp-group is-solo-group${soloCollapsed ? ' is-collapsed' : ''}">
              <header class="cd-fp-group-head" data-group-key="${soloKey}">
                <div class="cd-fp-gh-left">
                  <button type="button" class="cd-fp-collapse-btn" title="${soloCollapsed ? 'คลิกเพื่อขยายดูจอฟาร์มเดี่ยว' : 'คลิกเพื่อพับเก็บจอฟาร์มเดี่ยว'}">${soloCollapsed ? '▶' : '▼'}</button>
                  <label class="cd-fp-group-check-wrap" title="ติ๊กเลือก/ยกเลิกเลือกทุกจอฟาร์มเดี่ยว">
                    <input type="checkbox" class="cd-fp-group-check" data-group-check="${soloKey}"${soloAllChecked ? ' checked' : ''} ${soloClients.length === 0 ? 'disabled' : ''}>
                  </label>
                  <span class="cd-fp-group-badge solo">⚔️ ฟาร์มเดี่ยว (Solo)</span>
                  <div class="cd-fp-gh-titles">
                    <div class="cd-fp-gh-main">
                      <span>ตัวละครที่ไม่ได้อยู่ในปาร์ตี้ (${soloClients.length} จอ)</span>
                    </div>
                    <div class="cd-fp-gh-meta">
                      <span class="cd-fp-meta-chip">🖥️ ออนไลน์ <b>${soloOnline}</b>/${soloClients.length} จอ</span>
                    </div>
                  </div>
                </div>
                ${
                  soloClients.length > 0
                    ? `<div class="cd-fp-gh-right">
                        <button type="button" class="cd-fp-group-sel-btn${soloAllChecked ? ' all-on' : soloSelected > 0 ? ' some-on' : ''}" data-group-select-btn="${soloKey}">
                          ${soloAllChecked ? '✅ เลือกโซโล่ทั้งหมดแล้ว' : '☑️ เลือกโซโล่ทั้งหมด'} (${soloSelected}/${soloClients.length})
                        </button>
                      </div>`
                    : ''
                }
              </header>
              ${
                soloCollapsed
                  ? ''
                  : soloClients.length > 0
                  ? `<div class="cd-fp-group-grid">${soloClients.map(renderClientCard).join('')}</div>`
                  : `<div style="color:#64748b;font-size:11px;padding:6px 10px;">ทุกโปรไฟล์ถูกจัดอยู่ในปาร์ตี้หมดแล้ว</div>`
              }
            </section>
          `;

          const fullClientsHtml = partySectionsHtml + soloSectionHtml;
          if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(clientsBox, fullClientsHtml);
          else clientsBox.innerHTML = fullClientsHtml;

          // Update indeterminate state for group checkboxes
          partyGroups.forEach(g => {
            const cb = clientsBox.querySelector(`input[data-group-check="${g.key}"]`);
            if (cb) cb.indeterminate = g.selectedCount > 0 && g.selectedCount < g.clients.length;
          });
          const soloCb = clientsBox.querySelector('input[data-group-check="solo"]');
          if (soloCb) soloCb.indeterminate = soloSelected > 0 && soloSelected < soloClients.length;
        } else {
          clientsBox.classList.remove('is-grouped');
          const flatHtml = state.clients.map(renderClientCard).join('');
          if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(clientsBox, flatHtml);
          else clientsBox.innerHTML = flatHtml;
        }
      }
    }

    const goBtn = document.getElementById('cd-fp-go');
    if (goBtn) {
      const validBuckets = buckets.filter(b => b.mapName && b.profileIds.length > 0);
      goBtn.disabled = busyApplyFarm || validBuckets.length === 0 || N === 0;
      if (M <= 1 && buckets[0]) {
        goBtn.textContent = buckets[0].mapName
          ? `🚀 สั่ง ${N} จอที่เลือกไปฟาร์ม "${formatMapWithLevel(buckets[0].mapName)}" (${buckets[0].card.name})`
          : 'ไม่สามารถเลือกแมพได้';
      } else {
        goBtn.textContent = `🚀 เฉลี่ย ${N} จอ ไปฟาร์ม ${M} การ์ดที่เลือกทันที`;
      }
    }
  }

  async function applyFarmMapToSelected(clearMode) {
    if (busyApplyFarm) return;
    const ids = Array.from(selectedProfileIds);
    if (ids.length === 0) {
      toast('กรุณาติ๊กเลือกจอที่ต้องการอย่างน้อย 1 จอ', 'warning');
      return;
    }

    let payload = null;
    const { buckets } = computeScreenDistribution();

    if (clearMode) {
      payload = {
        profileIds: ids,
        mapName: '',
        walkNow: true
      };
    } else {
      const validBuckets = buckets.filter(b => b.mapName && b.profileIds.length > 0);
      if (validBuckets.length === 0) {
        toast('กรุณาเลือกการ์ดที่มีแมพมอนสเตอร์เกิดอย่างน้อย 1 ใบ', 'warning');
        return;
      }
      payload = {
        assignments: validBuckets.map(b => ({
          profileIds: b.profileIds,
          mapName: b.mapName,
          cardId: b.card.id,
          cardName: b.card.name
        }))
      };
    }

    busyApplyFarm = true;
    renderFarmPanel();
    try {
      const res = await fetch(API + '/farm-map', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const j = await res.json();
      await fetchCardsData();
      if (j && j.success) {
        if (clearMode) {
          toast(`ปลดล็อกแมพการ์ดของ ${ids.length} จอแล้ว (กลับไปฟาร์มแมพตาม Plan Script เดิม)`, 'success');
        } else if (payload.assignments && payload.assignments.length > 1) {
          const summary = payload.assignments
            .map(a => `${a.cardName.replace(/ Card$/i, '')} → ${a.mapName} (${a.profileIds.length} จอ)`)
            .join(' · ');
          toast(`เฉลี่ยจอฟาร์มสำเร็จ + เพิ่มการ์ดเข้า Auto-Sell (≥1 ขายทันที)! ${summary}`, 'success');
        } else if (payload.assignments && payload.assignments[0]) {
          const a = payload.assignments[0];
          const autoCards = Array.isArray(j.autoSellCards) && j.autoSellCards.length > 0 ? j.autoSellCards.join(', ') : a.cardName;
          toast(`สั่ง ${a.profileIds.length} จอไปฟาร์ม "${a.mapName}" + 🏷️ ตั้ง Auto-Sell (≥1 ใบ ขายทันที): ${autoCards}`, 'success');
        }
      } else {
        toast((j && j.error) || 'สั่งเปลี่ยนแมพไม่สำเร็จ', 'error');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    } finally {
      busyApplyFarm = false;
      renderFarmPanel();
    }
  }

  async function clearAllOverrides() {
    const farmingIds = state.clients
      .filter(c => String(c.overrideFarmMap || '').trim())
      .map(c => String(c.id));
    if (farmingIds.length === 0) return;

    try {
      const res = await fetch(API + '/farm-map', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileIds: farmingIds,
          mapName: '',
          walkNow: true
        })
      });
      const j = await res.json();
      await fetchCardsData();
      if (j && j.success) {
        toast(`คืนค่าแมพตาม Plan Script เดิมให้ทั้ง ${farmingIds.length} จอเรียบร้อยแล้ว`, 'success');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    }
  }

  // =========================================================================
  // AUTO CARD BOOK TAB (📖 ซื้อการ์ดยัดสมุดอัตโนมัติ)
  // =========================================================================

  function fmtM(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return '1';
    return String(Number(n.toFixed(2)));
  }

  function fmtTimeClock(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '';
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mi}:${ss}`;
  }

  function fmtStatChip(st) {
    if (!st) return '';
    if (typeof st === 'string') return st;
    const label = String(st.stat || st.name || '').trim();
    const val = st.value;
    if (!label) return '';
    if (val == null || val === '') return label;
    const num = Number(val);
    if (Number.isFinite(num)) {
      const sign = num >= 0 ? '+' : '';
      return `${label} ${sign}${num}`;
    }
    return `${label} ${val}`;
  }

  function fmtBonusText(bonus) {
    if (!bonus) return '—';
    if (typeof bonus === 'string') return bonus || '—';
    if (Array.isArray(bonus)) {
      const parts = bonus.map(fmtStatChip).filter(Boolean);
      return parts.length > 0 ? parts.join(', ') : '—';
    }
    return String(bonus);
  }

  function normalizeCbFilterMode(v, allowNull = false) {
    if (v === 'all' || v === 'stats') return v;
    return allowNull ? null : 'all';
  }

  function normalizeCbStatList(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const raw of list) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  function getCbStatLabel(id) {
    return CB_STAT_LABEL_MAP.get(id) || id;
  }

  function buildCbStatGroupCatalog() {
    const serverMeta = new Map();
    const extraList = [];
    const seenExtra = new Set();

    const ingestEntry = entry => {
      if (!entry) return;
      if (typeof entry === 'string') {
        const id = entry.trim();
        if (!id) return;
        if (!serverMeta.has(id)) serverMeta.set(id, { id, label: CB_STAT_LABEL_MAP.get(id) || id, count: null });
        if (!CANONICAL_STAT_ID_SET.has(id) && !seenExtra.has(id)) {
          seenExtra.add(id);
          extraList.push(id);
        }
        return;
      }
      const id = String(entry.id || entry.key || entry.stat || '').trim();
      if (!id) return;
      const label = String(entry.label || entry.name || CB_STAT_LABEL_MAP.get(id) || id).trim();
      const rawCount = entry.cardCount != null ? entry.cardCount : entry.count != null ? entry.count : null;
      const count = rawCount != null && Number.isFinite(Number(rawCount)) ? Number(rawCount) : null;
      serverMeta.set(id, { id, label, count, primary: !!entry.primary });
      if (!CB_STAT_LABEL_MAP.has(id)) CB_STAT_LABEL_MAP.set(id, label);
      if (!CANONICAL_STAT_ID_SET.has(id) && !seenExtra.has(id)) {
        seenExtra.add(id);
        extraList.push(id);
      }
    };

    const sg = cbState.statGroups;
    if (Array.isArray(sg)) {
      sg.forEach(ingestEntry);
    } else if (sg && typeof sg === 'object') {
      Object.entries(sg).forEach(([k, v]) => {
        if (v && typeof v === 'object') ingestEntry(Object.assign({ id: k }, v));
        else ingestEntry({ id: k, count: v });
      });
    }

    const resolveItem = base => {
      const m = serverMeta.get(base.id);
      return {
        id: base.id,
        label: base.label || (m && m.label) || base.id,
        count: m ? m.count : null
      };
    };

    return {
      primary: CANONICAL_PRIMARY_STATS.map(resolveItem),
      secondary: CANONICAL_SECONDARY_STATS.map(resolveItem),
      extra: extraList.map(id => resolveItem({ id, label: (serverMeta.get(id) && serverMeta.get(id).label) || id }))
    };
  }

  function renderCbStatChipsHtml(selectedList, dataAttr, pidAttr = '') {
    const selectedSet = new Set(normalizeCbStatList(selectedList));
    const catalog = buildCbStatGroupCatalog();
    const renderChip = (item, extraCls = '') => {
      const on = selectedSet.has(item.id);
      const badge = item.count != null ? `<span class="cb-stat-cnt">${item.count}</span>` : '';
      return `<button type="button" class="cb-stat-chip-btn${extraCls}${on ? ' on' : ''}" ${dataAttr}="${esc(item.id)}"${pidAttr ? ` data-cb-pid="${esc(pidAttr)}"` : ''} aria-pressed="${on ? 'true' : 'false'}"><span>${esc(item.label)}</span>${badge}</button>`;
    };

    const primaryHtml = catalog.primary.map(it => renderChip(it, ' is-primary')).join('');
    const secondaryHtml = catalog.secondary.map(it => renderChip(it, '')).join('');
    const extraHtml = catalog.extra.length > 0
      ? `<div class="cb-stat-row is-extra"><span class="cb-stat-row-lbl">อื่นๆ จากเซิร์ฟเวอร์</span><div class="cb-stat-chips">${catalog.extra.map(it => renderChip(it, ' is-extra')).join('')}</div></div>`
      : '';

    return `
      <div class="cb-stat-row"><span class="cb-stat-row-lbl">สเตตัสหลัก</span><div class="cb-stat-chips">${primaryHtml}</div></div>
      <div class="cb-stat-row"><span class="cb-stat-row-lbl">สเตตัสรอง/พิเศษ</span><div class="cb-stat-chips">${secondaryHtml}</div></div>
      ${extraHtml}
    `;
  }

  function formatCbFilterBadgeText(mode, stats) {
    if (mode === 'stats') {
      const list = normalizeCbStatList(stats);
      if (list.length === 0) return '⚠️ ยังไม่เลือก Stat';
      const labels = list.map(getCbStatLabel);
      if (labels.length <= 3) return `🎯 ${labels.join(', ')}`;
      return `🎯 ${labels.slice(0, 3).join(', ')} +${labels.length - 3}`;
    }
    return 'ทั้งหมด';
  }

  function ensureCbProfileFilterDraft(pid) {
    let draft = cbProfileFilterDrafts.get(pid);
    if (!draft) {
      const prof = (cbState.profiles || []).find(x => String(x.profileId) === pid);
      draft = {
        filterMode: normalizeCbFilterMode(prof && prof.filterMode, true),
        selectedStats: normalizeCbStatList(prof && prof.selectedStats),
        dirty: false
      };
      cbProfileFilterDrafts.set(pid, draft);
    }
    return draft;
  }

  function renderCardBookGlobalFilterControls() {
    const mode = normalizeCbFilterMode(cbDraftFilterMode);
    document.querySelectorAll('#cb-filter-mode-group .cb-seg-btn').forEach(btn => {
      const on = btn.getAttribute('data-cb-filter-mode') === mode;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const wrap = document.getElementById('cb-stat-filter-wrap');
    if (wrap) wrap.hidden = mode !== 'stats';

    const selTxt = document.getElementById('cb-stat-selected-txt');
    const clearBtn = document.getElementById('cb-clear-stats-btn');
    const warnEl = document.getElementById('cb-stat-warn');
    const host = document.getElementById('cb-stat-chips-host');

    const count = cbDraftSelectedStats.length;
    if (selTxt) selTxt.textContent = `เลือกแล้ว ${count} Stat`;
    if (clearBtn) clearBtn.disabled = count === 0;
    if (warnEl) warnEl.hidden = !(mode === 'stats' && count === 0);
    if (host && mode === 'stats') {
      const html = renderCbStatChipsHtml(cbDraftSelectedStats, 'data-cb-stat');
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(host, html);
      else host.innerHTML = html;
    }
  }

  function applyActiveTabUI() {
    const isBook = activeTab === 'book';
    const isStone = activeTab === 'stone-book';
    const isMarket = !isBook && !isStone;
    const drawer = document.getElementById('cd-drawer');
    const marketPane = document.getElementById('cd-market-pane');
    const bookPane = document.getElementById('cd-book-pane');
    const stonePane = document.getElementById('cd-stone-book-pane');
    const btnMarket = document.getElementById('cd-mode-market');
    const btnBook = document.getElementById('cd-mode-book');
    const btnStone = document.getElementById('cd-mode-stone-book');
    const h2 = document.getElementById('cd-head-h2');
    const sub = document.getElementById('cd-head-sub');
    const topFarmBtn = document.getElementById('cd-top-farm-btn');
    const scanBtn = document.getElementById('cd-scan-btn');

    if (drawer) drawer.classList.toggle('is-stone-mode', isStone);
    if (marketPane) marketPane.hidden = !isMarket;
    if (bookPane) bookPane.hidden = !isBook;
    if (stonePane) stonePane.hidden = !isStone;
    if (btnMarket) {
      btnMarket.classList.toggle('on', isMarket);
      btnMarket.setAttribute('aria-selected', isMarket ? 'true' : 'false');
    }
    if (btnBook) {
      btnBook.classList.toggle('on', isBook);
      btnBook.setAttribute('aria-selected', isBook ? 'true' : 'false');
    }
    if (btnStone) {
      btnStone.classList.toggle('on', isStone);
      btnStone.setAttribute('aria-selected', isStone ? 'true' : 'false');
    }
    if (topFarmBtn) topFarmBtn.hidden = !isMarket;
    if (scanBtn) scanBtn.hidden = !isMarket;

    if (h2) {
      h2.textContent = isStone
        ? '🪨 ซื้อศิลายัดสมุดอัตโนมัติ'
        : isBook
          ? '📖 ซื้อการ์ดยัดสมุดอัตโนมัติ'
          : '🃏 เช็คราคาการ์ด & เปลี่ยนแมพฟาร์ม';
    }
    if (sub) {
      sub.textContent = isStone
        ? 'ตรวจศิลาที่ยังขาดแต่ละชุด ซื้อเฉพาะศิลาปกติไม่แปรผันไม่เกินเพดานแล้วส่งเข้าสมุดให้เอง'
        : isBook
          ? 'ตรวจการ์ดที่ขาดในสมุดแต่ละจอ ซื้อเฉพาะ 0 ดาวไม่เกินเพดานแล้วส่งเข้าสมุดให้เอง'
          : 'ติ๊กเลือกได้หลายการ์ดเพื่อเฉลี่ยจอฟาร์มอัตโนมัติ · ซิงค์ราคากลางทุกเครื่อง';
    }

    if (!isMarket) {
      document.body.classList.remove('cd-fp-open');
      const fp = document.getElementById('cd-farm-panel');
      if (fp) {
        fp.classList.remove('is-open');
        fp.setAttribute('aria-hidden', 'true');
      }
      if (isBook) {
        renderCardBookAll(true);
      } else if (isStone && window.StoneBookUI && typeof window.StoneBookUI.mount === 'function') {
        window.StoneBookUI.mount(stonePane);
      }
    } else {
      renderFarmPanel(true);
    }
    renderCardBookTabBadge();
  }

  function switchActiveTab(tab) {
    const next = tab === 'stone-book' ? 'stone-book' : tab === 'book' ? 'book' : 'market';
    if (activeTab === next) return;
    const prev = activeTab;
    activeTab = next;
    try { localStorage.setItem(STORAGE_ACTIVE_TAB_KEY, next); } catch (_) {}
    applyActiveTabUI();
    if (isOpen) {
      if (prev === 'stone-book' && next !== 'stone-book' && window.StoneBookUI && typeof window.StoneBookUI.onDeactivate === 'function') {
        window.StoneBookUI.onDeactivate();
      }
      if (next === 'book') {
        fetchCardBookData(false);
        startCardBookPoll();
      } else if (next === 'stone-book') {
        stopCardBookPoll();
        if (window.StoneBookUI && typeof window.StoneBookUI.onActivate === 'function') {
          window.StoneBookUI.onActivate();
        }
      } else {
        stopCardBookPoll();
        fetchCardsData(true);
      }
    }
  }

  function startCardBookPoll() {
    if (cbPollTimer) return;
    cbPollTimer = setInterval(() => {
      if (isOpen && activeTab === 'book') fetchCardBookData(true);
    }, 6000);
  }

  function stopCardBookPoll() {
    if (cbPollTimer) {
      clearInterval(cbPollTimer);
      cbPollTimer = null;
    }
  }

  function bindCardBookEvents() {
    const maxPriceInp = document.getElementById('cb-max-price-m');
    const reserveInp = document.getElementById('cb-reserve-zeny');
    const cooldownInp = document.getElementById('cb-cooldown-sec');
    const depositBagCb = document.getElementById('cb-deposit-bag');
    const includeNightCb = document.getElementById('cb-include-night');
    const onlineOnlyCb = document.getElementById('cb-online-only');
    const presetsEl = document.getElementById('cb-price-presets');

    if (maxPriceInp) {
      maxPriceInp.addEventListener('input', () => {
        cbSettingsDirty = true;
        updateCardBookPricePreview();
    syncCardBookBulkLabels();
      });
      maxPriceInp.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveCardBookSettings(false);
        }
      });
      maxPriceInp.addEventListener('change', () => {
        saveCardBookSettings(true);
      });
    }

    if (reserveInp) {
      reserveInp.addEventListener('input', () => { cbSettingsDirty = true; });
      reserveInp.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveCardBookSettings(false);
        }
      });
      reserveInp.addEventListener('change', () => saveCardBookSettings(true));
    }

    if (cooldownInp) {
      cooldownInp.addEventListener('input', () => { cbSettingsDirty = true; });
      cooldownInp.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveCardBookSettings(false);
        }
      });
      cooldownInp.addEventListener('change', () => saveCardBookSettings(true));
    }

    if (depositBagCb) {
      depositBagCb.addEventListener('change', () => saveCardBookSettings(true));
    }
    if (includeNightCb) {
      includeNightCb.addEventListener('change', () => saveCardBookSettings(true));
    }
    if (onlineOnlyCb) {
      onlineOnlyCb.addEventListener('change', () => {
        cbOnlineOnly = !!onlineOnlyCb.checked;
        try { localStorage.setItem(STORAGE_CB_ONLINE_ONLY_KEY, cbOnlineOnly ? '1' : '0'); } catch (_) {}
        syncCardBookBulkLabels();
        renderCardBookClients(true);
      });
    }

    if (presetsEl) {
      presetsEl.addEventListener('click', e => {
        const chip = e.target.closest('button[data-cb-preset]');
        if (!chip) return;
        const val = Number(chip.getAttribute('data-cb-preset'));
        if (!Number.isFinite(val) || val <= 0) return;
        if (maxPriceInp) maxPriceInp.value = String(val);
        cbSettingsDirty = true;
        updateCardBookPricePreview();
    syncCardBookBulkLabels();
        saveCardBookSettings(true);
      });
    }

    const filterModeGroup = document.getElementById('cb-filter-mode-group');
    const clearStatsBtn = document.getElementById('cb-clear-stats-btn');
    const statChipsHost = document.getElementById('cb-stat-chips-host');

    if (filterModeGroup) {
      filterModeGroup.addEventListener('click', e => {
        const btn = e.target.closest('button[data-cb-filter-mode]');
        if (!btn) return;
        const nextMode = normalizeCbFilterMode(btn.getAttribute('data-cb-filter-mode'));
        if (cbDraftFilterMode === nextMode) return;
        cbDraftFilterMode = nextMode;
        cbSettingsDirty = true;
        renderCardBookGlobalFilterControls();
        const saveStatusEl = document.getElementById('cb-save-status');
        if (saveStatusEl) {
          saveStatusEl.textContent = 'ยังไม่บันทึก';
          saveStatusEl.classList.add('is-dirty');
        }
        saveCardBookSettings(true);
      });
    }

    if (clearStatsBtn) {
      clearStatsBtn.addEventListener('click', () => {
        if (cbDraftSelectedStats.length === 0) return;
        cbDraftSelectedStats = [];
        cbSettingsDirty = true;
        renderCardBookGlobalFilterControls();
        saveCardBookSettings(true);
      });
    }

    if (statChipsHost) {
      statChipsHost.addEventListener('click', e => {
        const chip = e.target.closest('button[data-cb-stat]');
        if (!chip) return;
        const statId = String(chip.getAttribute('data-cb-stat') || '');
        if (!statId) return;
        const idx = cbDraftSelectedStats.indexOf(statId);
        if (idx >= 0) cbDraftSelectedStats.splice(idx, 1);
        else cbDraftSelectedStats.push(statId);
        cbSettingsDirty = true;
        renderCardBookGlobalFilterControls();
        const saveStatusEl = document.getElementById('cb-save-status');
        if (saveStatusEl) {
          saveStatusEl.textContent = 'ยังไม่บันทึก';
          saveStatusEl.classList.add('is-dirty');
        }
        saveCardBookSettings(true);
      });
    }

    const saveBtn = document.getElementById('cb-save-btn');
    if (saveBtn) saveBtn.addEventListener('click', () => saveCardBookSettings(false));

    const scanAllBtn = document.getElementById('cb-scan-all-btn');
    if (scanAllBtn) scanAllBtn.addEventListener('click', () => triggerCardBookScan(null));

    const enableAllBtn = document.getElementById('cb-enable-all-btn');
    if (enableAllBtn) enableAllBtn.addEventListener('click', () => toggleCardBookProfile('*', true));

    const disableAllBtn = document.getElementById('cb-disable-all-btn');
    if (disableAllBtn) disableAllBtn.addEventListener('click', () => toggleCardBookProfile('*', false));

    const searchInp = document.getElementById('cb-search-inp');
    if (searchInp) {
      searchInp.addEventListener('input', e => {
        cbSearchQuery = String(e.target.value || '').trim().toLowerCase();
        renderCardBookClients(true);
      });
    }

    const clientsEl = document.getElementById('cb-clients-list');
    if (clientsEl) {
      clientsEl.addEventListener('change', e => {
        const toggleInp = e.target.closest('input[data-cb-toggle]');
        if (toggleInp) {
          const pid = String(toggleInp.getAttribute('data-cb-toggle') || '');
          if (pid) toggleCardBookProfile(pid, !!toggleInp.checked);
          return;
        }
        const ovInp = e.target.closest('input[data-cb-override]');
        if (ovInp) {
          const pid = String(ovInp.getAttribute('data-cb-override') || '');
          const raw = String(ovInp.value || '').trim();
          let val = null;
          if (raw !== '') {
            const parsed = Number(raw);
            if (!Number.isFinite(parsed) || parsed <= 0) {
              toast('เพดานราคาเฉพาะจอต้องเป็นตัวเลขมากกว่า 0', 'warning');
              return;
            }
            val = Math.min(500, Math.max(0.01, parsed));
          }
          updateCardBookProfileOverride(pid, val);
        }
      });

      clientsEl.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          const ovInp = e.target.closest('input[data-cb-override]');
          if (ovInp) {
            e.preventDefault();
            ovInp.blur();
          }
        }
      });

      clientsEl.addEventListener('click', e => {
        const clearOvBtn = e.target.closest('button[data-cb-clear-ov]');
        if (clearOvBtn) {
          const pid = String(clearOvBtn.getAttribute('data-cb-clear-ov') || '');
          if (pid) updateCardBookProfileOverride(pid, null);
          return;
        }
        const scanBtn = e.target.closest('button[data-cb-scan]');
        if (scanBtn) {
          const pid = String(scanBtn.getAttribute('data-cb-scan') || '');
          if (pid) triggerCardBookScan(pid);
          return;
        }
        const runBtn = e.target.closest('button[data-cb-run]');
        if (runBtn) {
          const pid = String(runBtn.getAttribute('data-cb-run') || '');
          if (pid) triggerCardBookRunOnce(pid);
          return;
        }
        const expBtn = e.target.closest('button[data-cb-expand]');
        if (expBtn) {
          const pid = String(expBtn.getAttribute('data-cb-expand') || '');
          if (!pid) return;
          if (cbExpandedIds.has(pid)) cbExpandedIds.delete(pid);
          else cbExpandedIds.add(pid);
          renderCardBookClients(true);
          return;
        }
        const pfToggleBtn = e.target.closest('button[data-cb-pf-toggle]');
        if (pfToggleBtn) {
          const pid = String(pfToggleBtn.getAttribute('data-cb-pf-toggle') || '');
          if (!pid) return;
          if (cbFilterEditorOpenIds.has(pid)) {
            cbFilterEditorOpenIds.delete(pid);
          } else {
            cbFilterEditorOpenIds.add(pid);
            const prof = (cbState.profiles || []).find(x => String(x.profileId) === pid);
            cbProfileFilterDrafts.set(pid, {
              filterMode: normalizeCbFilterMode(prof && prof.filterMode, true),
              selectedStats: normalizeCbStatList(prof && prof.selectedStats),
              dirty: false
            });
          }
          renderCardBookClients(true);
          return;
        }
        const pfModeBtn = e.target.closest('button[data-cb-pf-mode]');
        if (pfModeBtn) {
          const pid = String(pfModeBtn.getAttribute('data-cb-pid') || '');
          const rawMode = pfModeBtn.getAttribute('data-cb-pf-mode');
          const draft = ensureCbProfileFilterDraft(pid);
          draft.filterMode = rawMode === 'inherit' ? null : normalizeCbFilterMode(rawMode, true);
          draft.dirty = true;
          renderCardBookClients(true);
          return;
        }
        const pfStatBtn = e.target.closest('button[data-cb-pf-stat]');
        if (pfStatBtn) {
          const pid = String(pfStatBtn.getAttribute('data-cb-pid') || '');
          const statId = String(pfStatBtn.getAttribute('data-cb-pf-stat') || '');
          if (!pid || !statId) return;
          const draft = ensureCbProfileFilterDraft(pid);
          const idx = draft.selectedStats.indexOf(statId);
          if (idx >= 0) draft.selectedStats.splice(idx, 1);
          else draft.selectedStats.push(statId);
          draft.dirty = true;
          renderCardBookClients(true);
          return;
        }
        const pfClearBtn = e.target.closest('button[data-cb-pf-clear]');
        if (pfClearBtn) {
          const pid = String(pfClearBtn.getAttribute('data-cb-pf-clear') || '');
          const draft = ensureCbProfileFilterDraft(pid);
          draft.selectedStats = [];
          draft.dirty = true;
          renderCardBookClients(true);
          return;
        }
        const pfSaveBtn = e.target.closest('button[data-cb-pf-save]');
        if (pfSaveBtn) {
          const pid = String(pfSaveBtn.getAttribute('data-cb-pf-save') || '');
          const draft = ensureCbProfileFilterDraft(pid);
          saveCardBookProfileFilter(pid, draft.filterMode, draft.selectedStats);
        }
      });
    }

    const histToggle = document.getElementById('cb-history-toggle');
    if (histToggle) {
      histToggle.addEventListener('click', () => {
        cbHistoryCollapsed = !cbHistoryCollapsed;
        renderCardBookHistory();
      });
    }
  }

  function applyCardBookResponse(j) {
    if (!j || typeof j !== 'object') return;
    const payload = j.state && typeof j.state === 'object' ? j.state : j;
    cbState.loaded = true;
    if (payload.settings && typeof payload.settings === 'object') {
      cbState.settings = Object.assign({}, cbState.settings, payload.settings);
    } else if (j.settings && typeof j.settings === 'object') {
      cbState.settings = Object.assign({}, cbState.settings, j.settings);
    }
    if (payload.summary && typeof payload.summary === 'object') {
      cbState.summary = Object.assign({}, cbState.summary, payload.summary);
    }
    if (payload.statGroups !== undefined) {
      cbState.statGroups = payload.statGroups;
    }
    if (Array.isArray(payload.profiles)) {
      cbState.profiles = payload.profiles;
    }
    if (Array.isArray(payload.history)) {
      cbState.history = payload.history;
    }
    if (!cbSettingsDirty) {
      cbDraftFilterMode = normalizeCbFilterMode(cbState.settings.filterMode);
      cbDraftSelectedStats = normalizeCbStatList(cbState.settings.selectedStats);
    }
  }

  async function fetchCardBookData(isBackground = false) {
    try {
      const res = await fetch(BOOK_API);
      const j = await res.json();
      if (!j || !j.success) return;
      applyCardBookResponse(j);
      renderCardBookTabBadge();
      if (activeTab === 'book') {
        renderCardBookAll(!isBackground);
      }
    } catch (err) {
      if (!isBackground) console.warn('[CardBook] fetch error:', err);
    }
  }

  function syncCardBookBulkLabels() {
    const enBtn = document.getElementById('cb-enable-all-btn');
    const disBtn = document.getElementById('cb-disable-all-btn');
    if (enBtn) enBtn.textContent = cbOnlineOnly ? '✅ เปิดจอออนไลน์' : '✅ เปิดทุกจอ';
    if (disBtn) disBtn.textContent = cbOnlineOnly ? '⛔ ปิดจอออนไลน์' : '⛔ ปิดทุกจอ';
  }

  function updateCardBookPricePreview() {
    const inp = document.getElementById('cb-max-price-m');
    const preview = document.getElementById('cb-max-price-preview');
    const val = Number(inp ? inp.value : cbState.settings.maxPriceMillion);
    if (preview) {
      if (Number.isFinite(val) && val > 0) {
        preview.textContent = `= ${Math.round(val * 1000000).toLocaleString('th-TH')} z`;
      } else {
        preview.textContent = '= — z';
      }
    }
    document.querySelectorAll('#cb-price-presets .cb-preset-chip').forEach(btn => {
      const pv = Number(btn.getAttribute('data-cb-preset'));
      btn.classList.toggle('on', Number.isFinite(val) && Math.abs(val - pv) < 0.0001);
    });
  }

  function syncCardBookSettingsInputs(force = false) {
    const card = document.getElementById('cb-settings-card');
    if (!card) return;
    if (!force && (cbSettingsDirty || (window.PmUiGuard && window.PmUiGuard.isInteracting(card)))) {
      renderCardBookGlobalFilterControls();
      return;
    }
    const s = cbState.settings || {};
    const maxPriceInp = document.getElementById('cb-max-price-m');
    const reserveInp = document.getElementById('cb-reserve-zeny');
    const cooldownInp = document.getElementById('cb-cooldown-sec');
    const depositBagCb = document.getElementById('cb-deposit-bag');
    const includeNightCb = document.getElementById('cb-include-night');
    const onlineOnlyCb = document.getElementById('cb-online-only');

    if (maxPriceInp && document.activeElement !== maxPriceInp) {
      maxPriceInp.value = fmtM(s.maxPriceMillion != null ? s.maxPriceMillion : 1);
    }
    if (reserveInp && document.activeElement !== reserveInp) {
      reserveInp.value = String(Math.max(0, Math.round(Number(s.reserveZeny != null ? s.reserveZeny : 200000))));
    }
    if (cooldownInp && document.activeElement !== cooldownInp) {
      cooldownInp.value = String(Math.max(5, Math.round(Number(s.buyCooldownSec != null ? s.buyCooldownSec : 20))));
    }
    if (depositBagCb) depositBagCb.checked = s.depositExistingInBag !== false;
    if (includeNightCb) includeNightCb.checked = s.includeNightAlbum !== false;
    if (onlineOnlyCb) onlineOnlyCb.checked = cbOnlineOnly;

    if (!cbSettingsDirty) {
      cbDraftFilterMode = normalizeCbFilterMode(s.filterMode);
      cbDraftSelectedStats = normalizeCbStatList(s.selectedStats);
    }

    updateCardBookPricePreview();
    syncCardBookBulkLabels();
    renderCardBookGlobalFilterControls();

    const saveStatusEl = document.getElementById('cb-save-status');
    if (saveStatusEl) {
      saveStatusEl.textContent = cbSettingsDirty ? 'ยังไม่บันทึก' : cbLastSaveText;
      saveStatusEl.classList.toggle('is-dirty', cbSettingsDirty);
    }
  }

  async function saveCardBookSettings(silent) {
    if (cbSavingSettings) {
      cbPendingSave = true;
      return;
    }
    const maxPriceInp = document.getElementById('cb-max-price-m');
    const reserveInp = document.getElementById('cb-reserve-zeny');
    const cooldownInp = document.getElementById('cb-cooldown-sec');
    const depositBagCb = document.getElementById('cb-deposit-bag');
    const includeNightCb = document.getElementById('cb-include-night');

    const rawM = Number(maxPriceInp ? maxPriceInp.value : 1);
    const maxPriceMillion = Number.isFinite(rawM) && rawM > 0 ? Math.min(500, Math.max(0.01, rawM)) : 1;
    const rawReserve = Number(reserveInp ? reserveInp.value : 200000);
    const reserveZeny = Number.isFinite(rawReserve) && rawReserve >= 0 ? Math.round(rawReserve) : 0;
    const rawCd = Number(cooldownInp ? cooldownInp.value : 20);
    const buyCooldownSec = Number.isFinite(rawCd) ? Math.min(3600, Math.max(5, Math.round(rawCd))) : 20;

    const payload = {
      maxPriceMillion,
      reserveZeny,
      buyCooldownSec,
      depositExistingInBag: depositBagCb ? !!depositBagCb.checked : true,
      includeNightAlbum: includeNightCb ? !!includeNightCb.checked : true,
      filterMode: normalizeCbFilterMode(cbDraftFilterMode),
      selectedStats: normalizeCbStatList(cbDraftSelectedStats)
    };

    cbSavingSettings = true;
    const saveBtn = document.getElementById('cb-save-btn');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '⏳ กำลังบันทึก...';
    }
    try {
      const res = await fetch(BOOK_API + '/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const j = await res.json();
      if (j && j.success) {
        if (!cbPendingSave) {
          cbSettingsDirty = false;
          cbLastSaveText = `บันทึกแล้ว ${fmtTimeClock(Date.now())}`;
        }
        applyCardBookResponse(j);
        renderCardBookAll(true);
        if (!silent) toast(`บันทึกตั้งค่าสมุดการ์ดแล้ว (เพดาน ${fmtM(maxPriceMillion)}M z)`, 'success');
      } else {
        toast((j && j.error) || 'บันทึกตั้งค่าไม่สำเร็จ', 'error');
      }
    } catch (e) {
      toast('บันทึกตั้งค่าไม่สำเร็จ: ' + e.message, 'error');
    } finally {
      cbSavingSettings = false;
      const b2 = document.getElementById('cb-save-btn');
      if (b2) {
        b2.disabled = false;
        b2.textContent = '💾 บันทึกตั้งค่า';
      }
      if (cbPendingSave) {
        cbPendingSave = false;
        saveCardBookSettings(true);
      }
    }
  }

  async function saveCardBookProfileFilter(profileId, filterMode, selectedStats) {
    const cleanMode = normalizeCbFilterMode(filterMode, true);
    const cleanStats = normalizeCbStatList(selectedStats);
    try {
      const res = await fetch(BOOK_API + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId,
          filterMode: cleanMode,
          selectedStats: cleanMode === 'stats' ? cleanStats : null
        })
      });
      const j = await res.json();
      if (j && j.success) {
        const draft = cbProfileFilterDrafts.get(profileId);
        if (draft) draft.dirty = false;
        cbFilterEditorOpenIds.delete(profileId);
        applyCardBookResponse(j);
        renderCardBookAll(true);
        toast(
          cleanMode === null
            ? 'ตั้งจอนี้ให้ใช้ตัวกรอง Stat ค่ากลางแล้ว'
            : cleanMode === 'all'
              ? 'ตั้งจอนี้ให้ยัดหมดทุกใบแล้ว'
              : `บันทึกตัวกรอง Stat เฉพาะจอแล้ว (${cleanStats.length} Stat)`,
          'success'
        );
      } else {
        toast((j && j.error) || 'บันทึกตัวกรอง Stat เฉพาะจอไม่สำเร็จ', 'error');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    }
  }

  async function toggleCardBookProfile(profileId, enabled) {
    try {
      const body = { profileId, enabled: !!enabled };
      if (profileId === '*') body.onlyOnline = cbOnlineOnly;
      const res = await fetch(BOOK_API + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const j = await res.json();
      if (j && j.success) {
        applyCardBookResponse(j);
        renderCardBookAll(true);
        if (profileId === '*') {
          toast(`${enabled ? 'เปิด' : 'ปิด'}ซื้อการ์ดยัดสมุด${cbOnlineOnly ? 'ทุกจอออนไลน์' : 'ทุกจอ'}แล้ว`, 'success');
        }
      } else {
        toast((j && j.error) || 'เปลี่ยนสถานะไม่สำเร็จ', 'error');
        renderCardBookClients(true);
      }
    } catch (e) {
      toast('เปลี่ยนสถานะไม่สำเร็จ: ' + e.message, 'error');
    }
  }

  async function updateCardBookProfileOverride(profileId, maxPriceMillion) {
    try {
      const res = await fetch(BOOK_API + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId, maxPriceMillion })
      });
      const j = await res.json();
      if (j && j.success) {
        applyCardBookResponse(j);
        renderCardBookAll(true);
        toast(
          maxPriceMillion != null
            ? `ตั้งเพดานเฉพาะจอนี้เป็น ${fmtM(maxPriceMillion)}M z แล้ว`
            : 'ล้างเพดานเฉพาะจอนี้แล้ว (ใช้ค่ารวม)',
          'success'
        );
      } else {
        toast((j && j.error) || 'ตั้งเพดานเฉพาะจอไม่สำเร็จ', 'error');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    }
  }

  async function triggerCardBookScan(profileId) {
    if (profileId) {
      if (cbScanningIds.has(profileId)) return;
      cbScanningIds.add(profileId);
    } else {
      if (cbScanningAll) return;
      cbScanningAll = true;
    }
    const scanAllBtn = document.getElementById('cb-scan-all-btn');
    if (!profileId && scanAllBtn) {
      scanAllBtn.disabled = true;
      scanAllBtn.textContent = '⏳ กำลังสแกน...';
    }
    renderCardBookClients(true);
    try {
      const res = await fetch(BOOK_API + '/scan-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileId ? { profileId } : {})
      });
      const j = await res.json();
      if (j && j.success) {
        applyCardBookResponse(j);
        toast(
          profileId
            ? 'สแกนสมุดการ์ดของจอนี้เรียบร้อยแล้ว'
            : `สแกนสมุดการ์ดเสร็จแล้ว ${Number(j.scannedCount || 0)} จอ`,
          'success'
        );
      } else {
        toast((j && j.error) || 'สแกนสมุดการ์ดไม่สำเร็จ', 'warning');
      }
    } catch (e) {
      toast('สแกนสมุดการ์ดไม่สำเร็จ: ' + e.message, 'error');
    } finally {
      if (profileId) cbScanningIds.delete(profileId);
      else cbScanningAll = false;
      const b2 = document.getElementById('cb-scan-all-btn');
      if (b2) {
        b2.disabled = false;
        b2.textContent = '🔍 สแกนสมุดทุกจอ';
      }
      renderCardBookAll(true);
    }
  }

  const CB_ACTION_LABELS = {
    bought_and_deposited: 'ซื้อและยัดการ์ดเข้าสมุดเรียบร้อยแล้ว',
    deposited_from_bag: 'ยัดการ์ด 0 ดาวจากกระเป๋าเข้าสมุดแล้ว',
    bought_pending_deposit: 'ซื้อการ์ดสำเร็จแล้ว (รอยัดเข้าสมุดรอบถัดไป)',
    insufficient_zeny: 'เงินไม่พอซื้อการ์ด (หลังหักเงินสำรองติดตัว)',
    no_matching_listing: 'ยังไม่พบการ์ด 0 ดาวที่ราคาไม่เกินเพดานในตลาด',
    no_candidates: 'ไม่พบการ์ดที่ยังขาดซึ่งพร้อมซื้อในรอบนี้'
  };

  async function triggerCardBookRunOnce(profileId) {
    if (!profileId || cbRunningIds.has(profileId)) return;
    cbRunningIds.add(profileId);
    renderCardBookClients(true);
    try {
      const res = await fetch(BOOK_API + '/run-once', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId })
      });
      const j = await res.json();
      if (j && j.success) {
        applyCardBookResponse(j);
        const r = j.result || {};
        const msg =
          r.message ||
          (r.action && CB_ACTION_LABELS[r.action]) ||
          'สั่งซื้อ+ยัดการ์ด 1 รอบเรียบร้อยแล้ว';
        toast(msg, r.error ? 'warning' : 'success');
      } else {
        if (j && j.state) applyCardBookResponse(j);
        toast((j && (j.error || (j.result && j.result.error))) || 'สั่งซื้อ+ยัดการ์ดไม่สำเร็จ', 'warning');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    } finally {
      cbRunningIds.delete(profileId);
      renderCardBookAll(true);
    }
  }

  function renderCardBookTabBadge() {
    const badge = document.getElementById('cd-mode-book-badge');
    if (badge) {
      const sum = cbState.summary || {};
      const enabledCount = Number(sum.enabledCount) || 0;
      const profiles = Array.isArray(cbState.profiles) ? cbState.profiles : [];
      const readyCount = profiles.reduce((acc, p) => {
        if (!p || !p.enabled || !p.online) return acc;
        return acc + Number(p.missingUnderLimitCount || 0) + Number(p.missingInBagCount || 0);
      }, 0);

      if (enabledCount > 0) {
        badge.className = readyCount > 0 ? 'cd-mode-badge has-ready' : 'cd-mode-badge on';
        badge.textContent = readyCount > 0 ? `${enabledCount} · ${readyCount}` : `${enabledCount}`;
        badge.title = readyCount > 0
          ? `เปิดใช้งาน ${enabledCount} จอ · พบการ์ดพร้อมซื้อ/ยัด ${readyCount} ใบ`
          : `เปิดใช้งาน ${enabledCount} จอ`;
      } else {
        badge.className = 'cd-mode-badge';
        badge.textContent = '';
        badge.title = '';
      }
    }

    const sbBadge = document.getElementById('cd-stone-book-active-badge');
    if (sbBadge) {
      const sbSum = window.StoneBookUI && typeof window.StoneBookUI.getBadgeSummary === 'function'
        ? window.StoneBookUI.getBadgeSummary()
        : { enabledCount: 0, readyCount: 0 };
      const sbEn = Number(sbSum.enabledCount) || 0;
      const sbReady = Number(sbSum.readyCount) || 0;
      if (sbEn > 0) {
        sbBadge.className = sbReady > 0 ? 'cd-mode-badge has-ready stone' : 'cd-mode-badge on stone';
        sbBadge.textContent = sbReady > 0 ? `${sbEn} · ${sbReady}` : `${sbEn}`;
        sbBadge.title = sbReady > 0
          ? `เปิดใช้งาน ${sbEn} จอ · พบศิลาพร้อมซื้อ/ยัด ${sbReady} ชิ้น`
          : `เปิดใช้งาน ${sbEn} จอ`;
      } else {
        sbBadge.className = 'cd-mode-badge';
        sbBadge.textContent = '';
        sbBadge.title = '';
      }
    }

    updateFloatingTabBadge();
  }

  function renderCardBookSummary() {
    const sum = cbState.summary || {};
    const profiles = Array.isArray(cbState.profiles) ? cbState.profiles : [];
    const totalProfiles = profiles.length;
    const enabledCount = Number(sum.enabledCount) || 0;
    const onlineCount = Number(sum.onlineCount) || 0;
    const totalBought = Number(sum.totalBought) || 0;
    const totalDeposited = Number(sum.totalDeposited) || 0;
    const totalSpent = Number(sum.totalSpent) || 0;
    const totalCatalog = Number(sum.totalCatalogCards) || 0;

    const elEn = document.getElementById('cb-sum-enabled');
    const elOn = document.getElementById('cb-sum-online');
    const elBo = document.getElementById('cb-sum-bought');
    const elDe = document.getElementById('cb-sum-deposited');
    const elSp = document.getElementById('cb-sum-spent');
    const elCa = document.getElementById('cb-sum-catalog');

    if (elEn) elEn.textContent = `${enabledCount} / ${totalProfiles} จอ`;
    if (elOn) elOn.textContent = `ออนไลน์ ${onlineCount} จอ`;
    if (elBo) elBo.textContent = `${totalBought.toLocaleString('th-TH')} ใบ`;
    if (elDe) elDe.textContent = `${totalDeposited.toLocaleString('th-TH')} ใบ`;
    if (elSp) elSp.textContent = `${Math.round(totalSpent).toLocaleString('th-TH')} z`;
    if (elCa) elCa.textContent = totalCatalog > 0 ? `สมุดทั้งหมด ${totalCatalog} ใบ` : 'สมุดทั้งหมด — ใบ';
  }

  function renderCardBookClients(force = true) {
    const listEl = document.getElementById('cb-clients-list');
    if (!listEl) return;
    if (!force && window.PmUiGuard && window.PmUiGuard.deferIfInteracting('cb-clients-list', listEl, () => renderCardBookClients(false))) {
      return;
    }

    const allProfiles = Array.isArray(cbState.profiles) ? cbState.profiles : [];
    const globalMaxM = Number(cbState.settings.maxPriceMillion || 1);
    const globalMaxZeny = Number(cbState.settings.maxPriceZeny || Math.round(globalMaxM * 1000000));
    const globalFilterMode = normalizeCbFilterMode(cbState.settings.filterMode);
    const globalSelectedStats = normalizeCbStatList(cbState.settings.selectedStats);

    let filtered = allProfiles.slice();
    if (cbOnlineOnly) {
      filtered = filtered.filter(p => p && p.online);
    }
    if (cbSearchQuery) {
      filtered = filtered.filter(p => {
        const hay = [p.charName, p.name, p.account, p.profileId].join(' ').toLowerCase();
        return hay.includes(cbSearchQuery);
      });
    }

    // Sort: online & enabled first, then online, then offline
    filtered.sort((a, b) => {
      const sa = (a.online ? 2 : 0) + (a.enabled ? 1 : 0);
      const sb = (b.online ? 2 : 0) + (b.enabled ? 1 : 0);
      if (sb !== sa) return sb - sa;
      return String(a.charName || a.name || '').localeCompare(String(b.charName || b.name || ''));
    });

    const countEl = document.getElementById('cb-client-count');
    if (countEl) {
      countEl.textContent = cbOnlineOnly
        ? `แสดง ${filtered.length} จอออนไลน์ (ทั้งหมด ${allProfiles.length})`
        : `${filtered.length} / ${allProfiles.length} จอ`;
    }

    if (filtered.length === 0) {
      const emptyMsg = !cbState.loaded
        ? 'กำลังโหลดข้อมูลสมุดการ์ด...'
        : cbOnlineOnly
        ? 'ไม่พบจอที่ออนไลน์อยู่ — ปิดตัวกรอง "แสดงเฉพาะจอออนไลน์" เพื่อดูทุกจอ'
        : 'ไม่พบจอที่ตรงกับเงื่อนไขการค้นหา';
      const emptyHtml = `<div class="cb-empty">${esc(emptyMsg)}</div>`;
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, emptyHtml);
      else listEl.innerHTML = emptyHtml;
      return;
    }

    const html = filtered.map(p => {
      const pid = String(p.profileId || '');
      const online = !!p.online;
      const inGame = !!p.inGame;
      const enabled = !!p.enabled;
      const isBusy = !!p.busy || cbScanningIds.has(pid) || cbRunningIds.has(pid);
      const canAct = online && inGame && !isBusy;
      const charName = p.charName || p.name || pid;
      const subName = p.charName && p.name && p.charName !== p.name ? ` (${p.name})` : '';
      const zeny = Number(p.zeny) || 0;
      const reg = Number(p.registeredCount) || 0;
      const total = Number(p.totalCards) || 0;
      const missing = Math.max(0, Number(p.missingCount != null ? p.missingCount : total - reg));
      const pct = total > 0 ? Math.min(100, Math.round((reg / total) * 100)) : 0;
      const underLimit = Number(p.missingUnderLimitCount) || 0;
      const inBag = Number(p.missingInBagCount) || 0;
      const effMaxZeny = Number(p.effectiveMaxPriceZeny) || (p.maxPriceMillion != null ? Math.round(Number(p.maxPriceMillion) * 1000000) : globalMaxZeny);
      const hasOverride = p.maxPriceMillion != null && Number(p.maxPriceMillion) > 0;
      const profFilterOv = normalizeCbFilterMode(p.filterMode, true);
      const hasFilterOv = profFilterOv === 'all' || profFilterOv === 'stats';
      const effFilterMode = normalizeCbFilterMode(p.effectiveFilterMode || profFilterOv || globalFilterMode);
      const effSelectedStats = normalizeCbStatList(
        Array.isArray(p.effectiveSelectedStats)
          ? p.effectiveSelectedStats
          : (hasFilterOv && Array.isArray(p.selectedStats) ? p.selectedStats : globalSelectedStats)
      );
      const isFiltered = effFilterMode === 'stats';
      const earned = Array.isArray(p.earnedStats) ? p.earnedStats : [];
      const topStats = earned.slice(0, 6);
      const extraStats = earned.slice(6);
      const missingPreview = Array.isArray(p.missingPreview) ? p.missingPreview : [];
      const matchingMissingCount = Number.isFinite(Number(p.matchingMissingCount))
        ? Number(p.matchingMissingCount)
        : Number.isFinite(Number(p.filteredMissingCount))
          ? Number(p.filteredMissingCount)
          : Number.isFinite(Number(p.candidateMissingCount))
            ? Number(p.candidateMissingCount)
            : missingPreview.filter(c => c && c.matchesFilter !== false).length;
      const isExpanded = cbExpandedIds.has(pid);
      const isFilterEditorOpen = cbFilterEditorOpenIds.has(pid);
      const boughtCount = Number(p.boughtCount) || 0;
      const depositedCount = Number(p.depositedCount) || 0;
      const totalSpent = Number(p.totalSpent) || 0;
      const scanLabel = cbScanningIds.has(pid) ? '⏳ สแกน...' : '🔍 สแกน';
      const runLabel = cbRunningIds.has(pid) ? '⏳ กำลังทำ...' : '⚡ ซื้อ+ยัด 1 รอบ';

      const filterBadgeText = formatCbFilterBadgeText(effFilterMode, effSelectedStats) + (hasFilterOv ? ' (ตั้งแยก)' : '');
      const filterBadgeCls = effFilterMode === 'stats' && effSelectedStats.length === 0
        ? 'cb-filter-badge is-warn'
        : hasFilterOv
          ? 'cb-filter-badge is-override'
          : effFilterMode === 'stats'
            ? 'cb-filter-badge is-stat'
            : 'cb-filter-badge';

      let pfEditorHtml = '';
      if (isFilterEditorOpen) {
        const draft = ensureCbProfileFilterDraft(pid);
        const dm = draft.filterMode;
        const ds = draft.selectedStats;
        pfEditorHtml = `
          <div class="cb-pf-editor">
            <div class="cb-pf-head">
              <span>🎯 กรอง Stat การ์ดเฉพาะจอนี้</span>
              <div class="cb-seg-group cb-seg-sm">
                <button type="button" class="cb-seg-btn${dm === null ? ' on' : ''}" data-cb-pf-mode="inherit" data-cb-pid="${esc(pid)}">ใช้ค่ากลาง</button>
                <button type="button" class="cb-seg-btn${dm === 'all' ? ' on' : ''}" data-cb-pf-mode="all" data-cb-pid="${esc(pid)}">ยัดหมด</button>
                <button type="button" class="cb-seg-btn${dm === 'stats' ? ' on' : ''}" data-cb-pf-mode="stats" data-cb-pid="${esc(pid)}">เลือกเฉพาะ Stat</button>
              </div>
            </div>
            ${dm === 'stats' ? `
              <div class="cb-stat-filter-bar">
                <span class="cb-stat-selected-txt">เลือกแล้ว ${ds.length} Stat</span>
                <button type="button" class="cb-link-clear" data-cb-pf-clear="${esc(pid)}"${ds.length === 0 ? ' disabled' : ''}>ล้างที่เลือก</button>
              </div>
              <div class="cb-pf-chips">${renderCbStatChipsHtml(ds, 'data-cb-pf-stat', pid)}</div>
              ${ds.length === 0 ? '<div class="cb-stat-warn">⚠️ กรุณาเลือก Stat อย่างน้อย 1 อย่าง (หากไม่เลือก บอทจะไม่ซื้อ/ไม่ยัดการ์ด)</div>' : ''}
            ` : `
              <div class="cb-pf-hint">${dm === null ? `จะใช้ค่ากลาง (${esc(formatCbFilterBadgeText(globalFilterMode, globalSelectedStats))})` : 'จะยัดหมดทุกใบสำหรับจอนี้'}</div>
            `}
            <div class="cb-pf-actions">
              <button type="button" class="cb-btn-sm run" data-cb-pf-save="${esc(pid)}">💾 บันทึกตัวกรองจอนี้</button>
            </div>
          </div>
        `;
      }

      const statusBadge = !online
        ? '<span class="cb-status-pill off">ออฟไลน์</span>'
        : !inGame
        ? '<span class="cb-status-pill loading">กำลังเข้าเกม</span>'
        : isBusy
        ? '<span class="cb-status-pill busy">⏳ กำลังทำงาน</span>'
        : '<span class="cb-status-pill on">ออนไลน์</span>';

      const statsHtml = earned.length > 0
        ? topStats.map(s => `<span class="cb-stat-chip">${esc(fmtStatChip(s))}</span>`).join('') +
          (extraStats.length > 0
            ? `<span class="cb-stat-chip more" title="${esc(extraStats.map(fmtStatChip).join(' · '))}">+${extraStats.length}</span>`
            : '')
        : `<span class="cb-stat-empty">${p.lastScanAt ? 'ยังไม่มีสเตตัสสะสมจากสมุด' : 'กด "สแกน" เพื่ออ่านสเตตัสสมุดการ์ด'}</span>`;

      let missingHtml = '';
      if (isExpanded) {
        if (missingPreview.length === 0) {
          const emptyMsg = isFiltered && (p.lastScanAt || p.scanned) && missing > 0
            ? 'ไม่มีการ์ดที่ยังขาดซึ่งตรงเงื่อนไข Stat ที่เลือก'
            : missing > 0
              ? 'กด "สแกน" เพื่อโหลดรายการการ์ดที่ยังขาด'
              : 'ครบสมุดแล้วหรือยังไม่ได้สแกน';
          missingHtml = `<div class="cb-missing-box"><div class="cb-missing-empty">${esc(emptyMsg)}</div></div>`;
        } else {
          const rows = missingPreview.map(c => {
            const lp = Number(c.lowestPrice) || 0;
            const cardInBag = !!c.inBag;
            const cardUnder = lp > 0 && (c.underLimit === true || lp <= effMaxZeny);
            let priceBadge = '<span class="cb-m-price none">ไม่มีราคาตลาด</span>';
            if (cardInBag) {
              priceBadge = '<span class="cb-m-price bag">📦 มีในกระเป๋า</span>';
            } else if (cardUnder) {
              priceBadge = `<span class="cb-m-price ok">🟢 ${fmt(lp)} z</span>`;
            } else if (lp > 0) {
              priceBadge = `<span class="cb-m-price high">${fmt(lp)} z</span>`;
            }
            const nightBadge = c.album === 'night' ? '<span class="cb-night-badge">Night</span>' : '';
            const matches = !isFiltered || c.matchesFilter !== false;
            const missTag = isFiltered && !matches ? '<span class="cb-nomatch-tag">ไม่ตรง Stat</span>' : '';
            const bonusDisplay = c.bonusText || fmtBonusText(c.bonus);
            return `
              <div class="cb-missing-row${cardInBag ? ' is-bag' : cardUnder ? ' is-ok' : ''}${!matches ? ' is-dim' : ''}">
                <div class="cb-m-name">
                  <span>${esc(c.name || ('#' + c.itemId))}</span>
                  ${nightBadge}
                  ${missTag}
                </div>
                <div class="cb-m-bonus" title="${esc(bonusDisplay)}">${esc(bonusDisplay)}</div>
                <div class="cb-m-price-col">${priceBadge}</div>
              </div>
            `;
          }).join('');
          missingHtml = `<div class="cb-missing-box">${rows}</div>`;
        }
      }

      const actionLine = p.lastError
        ? `<div class="cb-last-line err">⚠️ ${esc(p.lastError)}</div>`
        : p.lastAction
        ? `<div class="cb-last-line ok">💬 ${esc(p.lastAction)}${p.lastActionAt ? ` <small>(${esc(relTime(p.lastActionAt))})</small>` : ''}</div>`
        : '';

      return `
        <article class="cb-client-card${enabled ? ' is-enabled' : ''}${online ? ' is-online' : ' is-offline'}" data-cb-pid="${esc(pid)}">
          <div class="cb-cc-top">
            <span class="cb-dot${online ? ' on' : ''}"></span>
            <div class="cb-cc-title">
              <div class="cb-cc-name-row">
                <b class="cb-cc-name">${esc(charName)}<span class="cb-cc-sub">${esc(subName)}</span></b>
                ${statusBadge}
              </div>
              <div class="cb-cc-meta">
                <span>💰 <b>${Math.round(zeny).toLocaleString('th-TH')}</b> z</span>
                ${hasOverride ? `<span class="cb-ov-badge">เพดานจอนี้ ${esc(fmtM(p.maxPriceMillion))}M</span>` : `<span class="cb-global-badge">ใช้เพดานรวม ${esc(fmtM(globalMaxM))}M</span>`}
                <span class="${filterBadgeCls}">${esc(filterBadgeText)}</span>
              </div>
            </div>
            <label class="cb-switch" title="${enabled ? 'ปิดระบบซื้อการ์ดยัดสมุดสำหรับจอนี้' : 'เปิดระบบซื้อการ์ดยัดสมุดสำหรับจอนี้'}">
              <input type="checkbox" data-cb-toggle="${esc(pid)}"${enabled ? ' checked' : ''}>
              <span class="cb-switch-track"><span class="cb-switch-thumb"></span></span>
            </label>
          </div>

          <div class="cb-progress-wrap">
            <div class="cb-progress-head">
              <span>สมุดการ์ด <b>${reg} / ${total}</b> ใบ (${pct}%)</span>
              <span class="cb-prog-chips">
                ${isFiltered ? `<span class="cb-pchip match">ตรงเงื่อนไข ${matchingMissingCount} / ขาด ${missing} ใบ</span>` : `<span class="cb-pchip miss">ขาด ${missing}</span>`}
                ${underLimit > 0 ? `<span class="cb-pchip ready">พร้อมซื้อ ${underLimit}</span>` : ''}
                ${inBag > 0 ? `<span class="cb-pchip bag">ในกระเป๋า ${inBag}</span>` : ''}
              </span>
            </div>
            <div class="cb-progress-bar">
              <div class="cb-progress-fill" style="width:${pct}%"></div>
            </div>
          </div>

          <div class="cb-stats-row">${statsHtml}</div>

          <div class="cb-cc-controls">
            <label class="cb-ov-wrap" title="ตั้งเพดานราคาสูงสุดเฉพาะจอนี้ (เว้นว่างเพื่อใช้ค่ารวม)">
              <span>เพดาน</span>
              <input type="number" class="cb-ov-inp${hasOverride ? ' is-set' : ''}" data-cb-override="${esc(pid)}" step="0.1" min="0.01" max="500" placeholder="${esc(fmtM(globalMaxM))}" value="${hasOverride ? esc(fmtM(p.maxPriceMillion)) : ''}">
              <span>M</span>
            </label>
            ${hasOverride ? `<button type="button" class="cb-ov-clear" data-cb-clear-ov="${esc(pid)}" title="ล้างเพดานเฉพาะจอ กลับไปใช้ค่ารวม">✕</button>` : ''}
            <button type="button" class="cb-btn-sm pf${isFilterEditorOpen ? ' on' : ''}" data-cb-pf-toggle="${esc(pid)}">🎯 กรอง Stat</button>
            <button type="button" class="cb-btn-sm scan" data-cb-scan="${esc(pid)}"${!canAct ? ' disabled' : ''}>${scanLabel}</button>
            <button type="button" class="cb-btn-sm run" data-cb-run="${esc(pid)}"${!canAct ? ' disabled' : ''}>${runLabel}</button>
            <button type="button" class="cb-btn-sm expand${isExpanded ? ' on' : ''}" data-cb-expand="${esc(pid)}">📋 การ์ดที่ขาด (${missing})</button>
          </div>

          ${pfEditorHtml}
          ${missingHtml}

          <div class="cb-cc-foot">
            <span>ซื้อแล้ว <b>${boughtCount}</b> · ยัดแล้ว <b>${depositedCount}</b> · ใช้ไป <b>${Math.round(totalSpent).toLocaleString('th-TH')}</b> z</span>
            <span>${p.lastScanAt ? `สแกน ${esc(relTime(p.lastScanAt))}` : 'ยังไม่เคยสแกน'}</span>
          </div>
          ${actionLine}
        </article>
      `;
    }).join('');

    if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, html);
    else listEl.innerHTML = html;
  }

  function renderCardBookHistory() {
    const titleEl = document.getElementById('cb-history-title');
    const arrowEl = document.getElementById('cb-history-arrow');
    const listEl = document.getElementById('cb-history-list');
    const history = Array.isArray(cbState.history) ? cbState.history : [];

    if (titleEl) titleEl.textContent = `📜 ประวัติการซื้อ & ยัดล่าสุด (${history.length})`;
    if (arrowEl) arrowEl.textContent = cbHistoryCollapsed ? '▶' : '▼';
    if (!listEl) return;
    listEl.hidden = cbHistoryCollapsed;
    if (cbHistoryCollapsed) return;

    if (history.length === 0) {
      const emptyHtml = '<div class="cb-history-empty">ยังไม่มีประวัติการซื้อหรือยัดการ์ด</div>';
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, emptyHtml);
      else listEl.innerHTML = emptyHtml;
      return;
    }

    const html = history.slice(0, 30).map(h => {
      const type = String(h.type || '').toLowerCase();
      const isPending = type === 'buy_pending' || type.includes('pending');
      const isBuy = !isPending && (type.includes('buy') || type.includes('bought'));
      const isDep = !isPending && (type.includes('deposit') || type.includes('register'));
      const badgeCls = isPending ? 'pending' : isBuy ? 'buy' : isDep ? 'dep' : 'info';
      const badgeTxt = isPending ? 'ซื้อรอยัด' : isBuy ? 'ซื้อ+ยัด' : isDep ? 'ยัดจากกระเป๋า' : (h.type || 'รายการ');
      const price = Number(h.price) || 0;
      return `
        <div class="cb-hist-item">
          <span class="cb-hist-time">${esc(fmtTimeClock(h.ts))}</span>
          <span class="cb-hist-badge ${badgeCls}">${esc(badgeTxt)}</span>
          <span class="cb-hist-main">
            <b>${esc(h.charName || h.profileId || '—')}</b>
            · ${esc(h.cardName || ('#' + (h.cardId || '')))}
            ${h.bonusText ? `<small class="cb-hist-bonus">(${esc(h.bonusText)})</small>` : ''}
            ${h.message && !h.cardName ? `<small>${esc(h.message)}</small>` : ''}
          </span>
          <span class="cb-hist-price">${price > 0 ? `${fmt(price)} z` : '—'}</span>
        </div>
      `;
    }).join('');

    if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, html);
    else listEl.innerHTML = html;
  }

  function renderCardBookAll(force = true) {
    renderCardBookTabBadge();
    renderCardBookSummary();
    syncCardBookSettingsInputs(force);
    renderCardBookClients(force);
    renderCardBookHistory();
  }

  function openDrawerOnTab(tab) {
    const next = tab === 'stone-book' ? 'stone-book' : tab === 'book' ? 'book' : 'market';
    activeTab = next;
    try { localStorage.setItem(STORAGE_ACTIVE_TAB_KEY, next); } catch (_) {}
    toggleDrawer(true);
  }

  function init() {
    buildDOM();
    window.openCardMarketDrawer = () => openDrawerOnTab('market');
    window.openCardBookDrawer = () => openDrawerOnTab('book');
    window.openStoneBookDrawer = () => openDrawerOnTab('stone-book');
    window.addEventListener('pm:stone-book-updated', () => {
      renderCardBookTabBadge();
    });
    const prevPartyHook = window.onPartyDataUpdated;
    window.onPartyDataUpdated = function (pData) {
      if (typeof prevPartyHook === 'function') {
        try { prevPartyHook(pData); } catch (_) {}
      }
      if (isOpen && activeTab === 'market' && farmPanelOpen) {
        renderFarmPanel();
      }
    };
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('openCards') === '1') {
        activeTab = 'market';
        const rawPick = String(params.get('selectCard') || '').trim();
        const picks = rawPick
          .split(',')
          .map(s => Number(s.trim()))
          .filter(Boolean);
        setTimeout(() => {
          toggleDrawer(true);
          if (picks.length > 0) {
            setTimeout(() => {
              selectedCardIds.clear();
              for (const id of picks) {
                selectedCardIds.add(id);
                ensureCardDefaultMap(id);
              }
              ensureDefaultSelectedProfiles();
              farmPanelOpen = true;
              renderAll();
            }, 600);
          }
        }, 250);
      }
    } catch (_) {}
    setTimeout(() => {
      fetchCardsData(true);
      fetchCardBookData(true);
    }, 1800);
    setInterval(() => {
      if (!isOpen) {
        fetchCardsData(true);
        fetchCardBookData(true);
      }
    }, 30000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
