// PmheeAether Manager — Auto Stone Book UI (ซื้อศิลายัดสมุดอัตโนมัติ)
// Backend: manager/stone_book_api.js (GET/POST /api/stone-book*)
(function () {
  'use strict';

  const API = (typeof API_BASE === 'string' ? API_BASE : '') + '/api/stone-book';
  const STORAGE_SB_ONLINE_ONLY_KEY = 'pelican_sb_online_only';

  const SB_PRICE_PRESETS = [
    { label: '50K', value: 0.05 },
    { label: '100K', value: 0.1 },
    { label: '200K', value: 0.2 },
    { label: '500K', value: 0.5 },
    { label: '1M', value: 1 },
    { label: '2M', value: 2 },
    { label: '5M', value: 5 }
  ];

  // Canonical stat groups (must match Card Book & backend contract)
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

  const CANONICAL_ID_SET = new Set([
    ...CANONICAL_PRIMARY_STATS.map(s => s.id),
    ...CANONICAL_SECONDARY_STATS.map(s => s.id)
  ]);

  const STAT_LABEL_MAP = new Map([
    ...CANONICAL_PRIMARY_STATS.map(s => [s.id, s.label]),
    ...CANONICAL_SECONDARY_STATS.map(s => [s.id, s.label])
  ]);

  const SB_ACTION_LABELS = {
    bought_and_deposited: 'ซื้อและยัดศิลาเข้าสมุดเรียบร้อยแล้ว',
    deposited_from_bag: 'ยัดศิลาจากกระเป๋าเข้าสมุดแล้ว',
    bought_pending_deposit: 'ซื้อศิลาสำเร็จแล้ว (รอยัดเข้าสมุดรอบถัดไป)',
    insufficient_zeny: 'เงินไม่พอซื้อศิลา (หลังหักเงินสำรองติดตัว)',
    no_matching_listing: 'ยังไม่พบศิลาที่ราคาไม่เกินเพดานในตลาด',
    no_candidates: 'ไม่พบศิลาที่ยังขาดซึ่งตรงเงื่อนไขในรอบนี้',
    empty_stat_filter: 'กรุณาเลือก Stat อย่างน้อย 1 อย่างก่อน',
    filter_empty: 'กรุณาเลือก Stat อย่างน้อย 1 อย่างก่อน'
  };

  const BAG_MAX_TIER_OPTIONS = [
    { value: 'common', label: 'เฉพาะ Common (+0) — แนะนำ' },
    { value: 'rare', label: 'Common–Rare (+0)' },
    { value: 'any', label: 'ทุกระดับ (+0)' }
  ];

  const esc = s =>
    String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));

  const toast = (t, k) => (typeof window.showToast === 'function' ? window.showToast(t, k) : console.log('[StoneBook]', t));
  const fmt = n => (n == null || isNaN(n) || Number(n) <= 0 ? '—' : Number(n).toLocaleString('th-TH'));

  function fmtM(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return '0.5';
    return String(Number(n.toFixed(3)));
  }

  function fmtTimeClock(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function relTime(ms) {
    if (!ms || ms <= 0) return 'ยังไม่เคยสแกน';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return `${diffSec} วินาทีที่แล้ว`;
    const m = Math.floor(diffSec / 60);
    if (m < 60) return `${m} นาทีที่แล้ว`;
    const h = Math.floor(m / 60);
    return `${h} ชม. ที่แล้ว`;
  }

  function fmtStatChip(st) {
    if (!st) return '';
    if (typeof st === 'string') return st;
    if (st.text) return String(st.text);
    const label = String(st.label || st.stat || st.name || '').trim();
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

  function fmtBonusSummary(bonus) {
    if (!bonus) return [];
    if (Array.isArray(bonus)) return bonus.map(fmtStatChip).filter(Boolean);
    if (typeof bonus === 'string') return bonus.split(/[,·]/).map(s => s.trim()).filter(Boolean);
    if (typeof bonus === 'object') {
      return Object.entries(bonus)
        .filter(([, v]) => v !== 0 && v != null && v !== '')
        .map(([k, v]) => fmtStatChip({ stat: k, value: v }))
        .filter(Boolean);
    }
    return [];
  }

  function normalizeFilterMode(v, allowNull = false) {
    if (v === 'all' || v === 'stats') return v;
    return allowNull ? null : 'all';
  }

  function normalizeStatList(list) {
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

  function loadSavedOnlineOnly() {
    try {
      const v = localStorage.getItem(STORAGE_SB_ONLINE_ONLY_KEY);
      if (v === '0') return false;
      if (v === '1') return true;
    } catch (_) {}
    return true;
  }

  // ------------------------------------------------------------------ state
  let container = null;
  let mounted = false;
  let drawerOpen = false;
  let active = false;
  let pollTimer = null;
  let bgPollTimer = null;

  let sbOnlineOnly = loadSavedOnlineOnly();
  let sbSearchQuery = '';
  let sbHistoryCollapsed = false;
  let sbSettingsDirty = false;
  let sbSavingSettings = false;
  let sbPendingSave = false;
  let sbScanningAll = false;
  let sbLastSaveText = '';

  const sbScanningIds = new Set();
  const sbRunningIds = new Set();
  const sbExpandedIds = new Set();
  const sbFilterEditorOpenIds = new Set();
  const sbProfileFilterDrafts = new Map(); // pid -> { filterMode: null|'all'|'stats', selectedStats: string[], dirty: boolean }

  let sbState = {
    loaded: false,
    settings: {
      maxPriceMillion: 0.5,
      maxPriceZeny: 500000,
      reserveZeny: 200000,
      buyCooldownSec: 20,
      depositExistingInBag: true,
      bagMaxTier: 'common',
      includeWorld3: true,
      filterMode: 'all',
      selectedStats: []
    },
    summary: {
      enabledCount: 0,
      onlineCount: 0,
      totalBought: 0,
      totalDeposited: 0,
      totalSpent: 0,
      totalCatalogStones: 0,
      totalFamilies: 0
    },
    statGroups: [],
    discoveredStats: [],
    profiles: [],
    history: []
  };

  let draftFilterMode = 'all';
  let draftSelectedStats = [];

  // ------------------------------------------------------------------ stat group helpers
  function buildStatGroupCatalog() {
    const serverMeta = new Map();
    const extraList = [];
    const seenExtra = new Set();

    const ingestEntry = (entry, isDiscovered = false) => {
      if (!entry) return;
      if (typeof entry === 'string') {
        const id = entry.trim();
        if (!id) return;
        if (isDiscovered && CANONICAL_ID_SET.has(id)) return;
        if (!serverMeta.has(id)) serverMeta.set(id, { id, label: STAT_LABEL_MAP.get(id) || id, count: null });
        if (!CANONICAL_ID_SET.has(id) && !seenExtra.has(id)) {
          seenExtra.add(id);
          extraList.push(id);
        }
        return;
      }
      const id = String(entry.id || entry.key || entry.stat || '').trim();
      if (!id) return;
      // Never let discoveredStats overwrite canonical statGroups metadata or duplicate grouped stats
      if (isDiscovered && (CANONICAL_ID_SET.has(id) || (entry.group && CANONICAL_ID_SET.has(String(entry.group).trim().toUpperCase())))) {
        return;
      }
      const label = String(entry.label || entry.name || STAT_LABEL_MAP.get(id) || id).trim();
      const famCount = Array.isArray(entry.families)
        ? entry.families.length
        : (entry.familyCount != null && Number.isFinite(Number(entry.familyCount)) ? Number(entry.familyCount) : null);
      const rawCount =
        entry.stoneCount != null ? entry.stoneCount
          : entry.count != null ? entry.count
            : null;
      const count = rawCount != null && Number.isFinite(Number(rawCount)) ? Number(rawCount) : null;
      const subLabel =
        famCount != null && count != null && count > 0
          ? `${famCount}ชุด/${count}ศิลา`
          : famCount != null && famCount > 0
            ? `${famCount}ชุด`
            : count != null
              ? String(count)
              : '';
      serverMeta.set(id, { id, label, count, subLabel, primary: !!entry.primary });
      if (!STAT_LABEL_MAP.has(id)) STAT_LABEL_MAP.set(id, label);
      if (!CANONICAL_ID_SET.has(id) && !seenExtra.has(id)) {
        seenExtra.add(id);
        extraList.push(id);
      }
    };

    const sg = sbState.statGroups;
    if (Array.isArray(sg)) {
      sg.forEach(entry => ingestEntry(entry, false));
    } else if (sg && typeof sg === 'object') {
      Object.entries(sg).forEach(([k, v]) => {
        if (v && typeof v === 'object') ingestEntry(Object.assign({ id: k }, v), false);
        else ingestEntry({ id: k, count: v }, false);
      });
    }
    const ds = sbState.discoveredStats;
    if (Array.isArray(ds)) {
      ds.forEach(entry => ingestEntry(entry, true));
    } else if (ds && typeof ds === 'object') {
      Object.entries(ds).forEach(([k, v]) => {
        if (v && typeof v === 'object') ingestEntry(Object.assign({ id: k }, v), true);
        else ingestEntry({ id: k, count: v }, true);
      });
    }

    const resolveItem = base => {
      const m = serverMeta.get(base.id);
      return {
        id: base.id,
        label: base.label || (m && m.label) || base.id,
        count: m ? m.count : null,
        subLabel: m ? (m.subLabel || (m.count != null ? String(m.count) : '')) : ''
      };
    };

    return {
      primary: CANONICAL_PRIMARY_STATS.map(resolveItem),
      secondary: CANONICAL_SECONDARY_STATS.map(resolveItem),
      extra: extraList.map(id => resolveItem({ id, label: (serverMeta.get(id) && serverMeta.get(id).label) || id }))
    };
  }

  function getStatLabel(id) {
    return STAT_LABEL_MAP.get(id) || id;
  }

  function renderStatChipsHtml(selectedList, dataAttr, pidAttr = '') {
    const selectedSet = new Set(normalizeStatList(selectedList));
    const catalog = buildStatGroupCatalog();
    const renderChip = (item, extraCls = '') => {
      const on = selectedSet.has(item.id);
      const badge = item.subLabel ? `<span class="sb-stat-cnt">${esc(item.subLabel)}</span>` : '';
      return `<button type="button" class="sb-stat-chip-btn${extraCls}${on ? ' on' : ''}" ${dataAttr}="${esc(item.id)}"${pidAttr ? ` data-sb-pid="${esc(pidAttr)}"` : ''} aria-pressed="${on ? 'true' : 'false'}"><span>${esc(item.label)}</span>${badge}</button>`;
    };

    const primaryHtml = catalog.primary.map(it => renderChip(it, ' is-primary')).join('');
    const secondaryHtml = catalog.secondary.map(it => renderChip(it, '')).join('');
    const extraHtml = catalog.extra.length > 0
      ? `<div class="sb-stat-row is-extra"><span class="sb-stat-row-lbl">อื่นๆ จากเซิร์ฟเวอร์</span><div class="sb-stat-chips">${catalog.extra.map(it => renderChip(it, ' is-extra')).join('')}</div></div>`
      : '';

    return `
      <div class="sb-stat-row"><span class="sb-stat-row-lbl">สเตตัสหลัก</span><div class="sb-stat-chips">${primaryHtml}</div></div>
      <div class="sb-stat-row"><span class="sb-stat-row-lbl">สเตตัสรอง/พิเศษ</span><div class="sb-stat-chips">${secondaryHtml}</div></div>
      ${extraHtml}
    `;
  }

  function formatFilterBadgeText(mode, stats) {
    if (mode === 'stats') {
      const list = normalizeStatList(stats);
      if (list.length === 0) return '⚠️ ยังไม่เลือก Stat';
      const labels = list.map(getStatLabel);
      if (labels.length <= 3) return `🎯 ${labels.join(', ')}`;
      return `🎯 ${labels.slice(0, 3).join(', ')} +${labels.length - 3}`;
    }
    return 'ทั้งหมด';
  }

  // ------------------------------------------------------------------ DOM mount
  function buildMarkup() {
    const presetsHtml = SB_PRICE_PRESETS.map(
      p => `<button type="button" class="sb-preset-chip" data-sb-preset="${p.value}">${esc(p.label)}</button>`
    ).join('');
    const tierOptionsHtml = BAG_MAX_TIER_OPTIONS.map(
      o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`
    ).join('');

    return `
      <section class="sb-summary" id="sb-summary">
        <div class="cd-sum-box sb-sum-box">
          <span>เปิดใช้งาน</span>
          <b id="sb-sum-enabled">0 / 0 จอ</b>
          <small id="sb-sum-online">ออนไลน์ 0 จอ</small>
        </div>
        <div class="cd-sum-box sb-sum-box">
          <span>ซื้อเข้าสมุดแล้ว</span>
          <b id="sb-sum-bought">0 ศิลา</b>
          <small>ซื้อเฉพาะศิลาปกติไม่แปรผัน</small>
        </div>
        <div class="cd-sum-box sb-sum-box">
          <span>ยัดจากกระเป๋า</span>
          <b id="sb-sum-deposited">0 ศิลา</b>
          <small>ป้องกันศิลาหายาก/ตีบวก</small>
        </div>
        <div class="cd-sum-box sb-sum-box">
          <span>ใช้ Zeny รวม</span>
          <b id="sb-sum-spent">0 z</b>
          <small id="sb-sum-catalog">สมุดทั้งหมด — ศิลา</small>
        </div>
      </section>

      <section class="sb-settings-card" id="sb-settings-card">
        <div class="sb-settings-head">
          <span class="sb-settings-title">🪨 ตั้งค่ารวมระบบซื้อศิลายัดสมุด</span>
          <span class="sb-save-status" id="sb-save-status"></span>
        </div>

        <div class="sb-price-row">
          <label class="sb-field sb-field-wide" for="sb-max-price-m">
            <span class="sb-field-lbl">ราคาสูงสุดต่อศิลา (M Zeny)</span>
            <div class="sb-inp-unit-wrap">
              <input type="number" class="sb-inp" id="sb-max-price-m" step="0.01" min="0.001" max="500" value="0.5">
              <span class="sb-unit">M</span>
              <span class="sb-price-preview" id="sb-max-price-preview">= 500,000 z</span>
            </div>
          </label>
          <div class="sb-presets" id="sb-price-presets">${presetsHtml}</div>
        </div>

        <div class="sb-filter-box" id="sb-filter-box">
          <div class="sb-filter-head">
            <span class="sb-field-lbl">🎯 โหมดเลือกศิลาเข้าสมุด</span>
            <div class="sb-seg-group" id="sb-filter-mode-group" role="group" aria-label="โหมดเลือกศิลา">
              <button type="button" class="sb-seg-btn on" data-sb-filter-mode="all">ยัดหมดทุกศิลา</button>
              <button type="button" class="sb-seg-btn" data-sb-filter-mode="stats">เลือกเฉพาะ Stat</button>
            </div>
          </div>
          <div class="sb-stat-filter-wrap" id="sb-stat-filter-wrap" hidden>
            <div class="sb-stat-filter-bar">
              <span class="sb-stat-selected-txt" id="sb-stat-selected-txt">เลือกแล้ว 0 Stat</span>
              <button type="button" class="sb-link-clear" id="sb-clear-stats-btn">ล้างที่เลือก</button>
            </div>
            <div id="sb-stat-chips-host"></div>
            <div class="sb-stat-warn" id="sb-stat-warn" hidden>⚠️ กรุณาเลือก Stat อย่างน้อย 1 อย่าง (หากไม่เลือก บอทจะไม่ซื้อ/ไม่ยัดศิลา)</div>
          </div>
        </div>

        <div class="sb-secondary-row">
          <label class="sb-field" for="sb-reserve-zeny">
            <span class="sb-field-lbl">เงินสำรองติดตัว (z)</span>
            <input type="number" class="sb-inp" id="sb-reserve-zeny" step="10000" min="0" value="200000">
          </label>
          <label class="sb-field" for="sb-cooldown-sec">
            <span class="sb-field-lbl">เว้นช่วงซื้อ (วิ)</span>
            <input type="number" class="sb-inp" id="sb-cooldown-sec" step="1" min="5" max="3600" value="20">
          </label>
          <label class="sb-field sb-field-tier" for="sb-bag-max-tier">
            <span class="sb-field-lbl">ระดับสูงสุดที่ยัดจากกระเป๋า</span>
            <select class="sb-sel" id="sb-bag-max-tier">${tierOptionsHtml}</select>
          </label>
        </div>

        <div class="sb-toggles-row">
          <label class="sb-check-pill">
            <input type="checkbox" id="sb-deposit-bag" checked>
            <span>ยัดศิลาที่มีในกระเป๋าก่อนซื้อ</span>
          </label>
          <label class="sb-check-pill">
            <input type="checkbox" id="sb-include-world3" checked>
            <span>รวมศิลาโลก 3</span>
          </label>
          <label class="sb-check-pill online-pill">
            <input type="checkbox" id="sb-online-only"${sbOnlineOnly ? ' checked' : ''}>
            <span>เฉพาะจอออนไลน์</span>
          </label>
        </div>

        <div class="sb-actions-row">
          <button type="button" class="sb-btn sb-btn-primary" id="sb-save-btn">💾 บันทึกตั้งค่า</button>
          <button type="button" class="sb-btn sb-btn-scan" id="sb-scan-all-btn">🔍 สแกนทุกจอ</button>
          <button type="button" class="sb-btn sb-btn-on" id="sb-enable-all-btn">✅ เปิดทุกจอ</button>
          <button type="button" class="sb-btn sb-btn-off" id="sb-disable-all-btn">⛔ ปิดทุกจอ</button>
        </div>
      </section>

      <div class="sb-filter-bar">
        <input type="text" class="cd-search-inp sb-search-inp" id="sb-search-inp" placeholder="🔍 ค้นหาจอ / ตัวละคร..." autocomplete="off">
        <span class="sb-client-count" id="sb-client-count">0 จอ</span>
      </div>

      <div class="sb-clients-list" id="sb-clients-list"></div>

      <section class="sb-history-section" id="sb-history-section">
        <button type="button" class="sb-history-head" id="sb-history-toggle">
          <span id="sb-history-title">📜 ประวัติการซื้อ &amp; ยัดศิลาล่าสุด (0)</span>
          <span id="sb-history-arrow">▼</span>
        </button>
        <div class="sb-history-list" id="sb-history-list"></div>
      </section>
    `;
  }

  function mount(el) {
    const target = el || document.getElementById('cd-stone-book-pane');
    if (!target) return false;
    if (mounted && container === target) return true;
    container = target;
    container.innerHTML = buildMarkup();
    mounted = true;
    bindEvents();
    renderAll(true);
    return true;
  }

  // ------------------------------------------------------------------ events
  function bindEvents() {
    if (!container) return;

    const maxPriceInp = container.querySelector('#sb-max-price-m');
    const reserveInp = container.querySelector('#sb-reserve-zeny');
    const cooldownInp = container.querySelector('#sb-cooldown-sec');
    const tierSel = container.querySelector('#sb-bag-max-tier');
    const depositBagCb = container.querySelector('#sb-deposit-bag');
    const world3Cb = container.querySelector('#sb-include-world3');
    const onlineOnlyCb = container.querySelector('#sb-online-only');
    const presetsEl = container.querySelector('#sb-price-presets');
    const modeGroup = container.querySelector('#sb-filter-mode-group');
    const clearStatsBtn = container.querySelector('#sb-clear-stats-btn');
    const chipsHost = container.querySelector('#sb-stat-chips-host');

    if (maxPriceInp) {
      maxPriceInp.addEventListener('input', () => {
        sbSettingsDirty = true;
        updatePricePreview();
        updateSaveStatus();
      });
      maxPriceInp.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveSettings(false);
        }
      });
      maxPriceInp.addEventListener('change', () => saveSettings(true));
    }

    if (reserveInp) {
      reserveInp.addEventListener('input', () => { sbSettingsDirty = true; updateSaveStatus(); });
      reserveInp.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); saveSettings(false); }
      });
      reserveInp.addEventListener('change', () => saveSettings(true));
    }

    if (cooldownInp) {
      cooldownInp.addEventListener('input', () => { sbSettingsDirty = true; updateSaveStatus(); });
      cooldownInp.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); saveSettings(false); }
      });
      cooldownInp.addEventListener('change', () => saveSettings(true));
    }

    if (tierSel) tierSel.addEventListener('change', () => { sbSettingsDirty = true; saveSettings(true); });
    if (depositBagCb) depositBagCb.addEventListener('change', () => { sbSettingsDirty = true; saveSettings(true); });
    if (world3Cb) world3Cb.addEventListener('change', () => { sbSettingsDirty = true; saveSettings(true); });

    if (onlineOnlyCb) {
      onlineOnlyCb.addEventListener('change', () => {
        sbOnlineOnly = !!onlineOnlyCb.checked;
        try { localStorage.setItem(STORAGE_SB_ONLINE_ONLY_KEY, sbOnlineOnly ? '1' : '0'); } catch (_) {}
        syncBulkLabels();
        renderClients(true);
      });
    }

    if (presetsEl) {
      presetsEl.addEventListener('click', e => {
        const chip = e.target.closest('button[data-sb-preset]');
        if (!chip) return;
        const val = Number(chip.getAttribute('data-sb-preset'));
        if (!Number.isFinite(val) || val <= 0) return;
        if (maxPriceInp) maxPriceInp.value = String(val);
        sbSettingsDirty = true;
        updatePricePreview();
        saveSettings(true);
      });
    }

    if (modeGroup) {
      modeGroup.addEventListener('click', e => {
        const btn = e.target.closest('button[data-sb-filter-mode]');
        if (!btn) return;
        const nextMode = normalizeFilterMode(btn.getAttribute('data-sb-filter-mode'));
        if (draftFilterMode === nextMode) return;
        draftFilterMode = nextMode;
        sbSettingsDirty = true;
        renderGlobalFilterControls();
        updateSaveStatus();
        saveSettings(true);
      });
    }

    if (clearStatsBtn) {
      clearStatsBtn.addEventListener('click', () => {
        if (draftSelectedStats.length === 0) return;
        draftSelectedStats = [];
        sbSettingsDirty = true;
        renderGlobalFilterControls();
        updateSaveStatus();
        saveSettings(true);
      });
    }

    if (chipsHost) {
      chipsHost.addEventListener('click', e => {
        const chip = e.target.closest('button[data-sb-stat]');
        if (!chip) return;
        const statId = String(chip.getAttribute('data-sb-stat') || '');
        if (!statId) return;
        const idx = draftSelectedStats.indexOf(statId);
        if (idx >= 0) draftSelectedStats.splice(idx, 1);
        else draftSelectedStats.push(statId);
        sbSettingsDirty = true;
        renderGlobalFilterControls();
        updateSaveStatus();
        saveSettings(true);
      });
    }

    const saveBtn = container.querySelector('#sb-save-btn');
    if (saveBtn) saveBtn.addEventListener('click', () => saveSettings(false));

    const scanAllBtn = container.querySelector('#sb-scan-all-btn');
    if (scanAllBtn) scanAllBtn.addEventListener('click', () => triggerScan(null));

    const enableAllBtn = container.querySelector('#sb-enable-all-btn');
    if (enableAllBtn) enableAllBtn.addEventListener('click', () => toggleProfile('*', true));

    const disableAllBtn = container.querySelector('#sb-disable-all-btn');
    if (disableAllBtn) disableAllBtn.addEventListener('click', () => toggleProfile('*', false));

    const searchInp = container.querySelector('#sb-search-inp');
    if (searchInp) {
      searchInp.addEventListener('input', e => {
        sbSearchQuery = String(e.target.value || '').trim().toLowerCase();
        renderClients(true);
      });
    }

    const clientsEl = container.querySelector('#sb-clients-list');
    if (clientsEl) {
      clientsEl.addEventListener('change', e => {
        const toggleInp = e.target.closest('input[data-sb-toggle]');
        if (toggleInp) {
          const pid = String(toggleInp.getAttribute('data-sb-toggle') || '');
          if (pid) toggleProfile(pid, !!toggleInp.checked);
          return;
        }
        const ovInp = e.target.closest('input[data-sb-override]');
        if (ovInp) {
          const pid = String(ovInp.getAttribute('data-sb-override') || '');
          const raw = String(ovInp.value || '').trim();
          let val = null;
          if (raw !== '') {
            const parsed = Number(raw);
            if (!Number.isFinite(parsed) || parsed <= 0) {
              toast('เพดานราคาเฉพาะจอต้องเป็นตัวเลขมากกว่า 0', 'warning');
              return;
            }
            val = Math.min(500, Math.max(0.001, parsed));
          }
          updateProfileOverride(pid, { maxPriceMillion: val });
        }
      });

      clientsEl.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          const ovInp = e.target.closest('input[data-sb-override]');
          if (ovInp) {
            e.preventDefault();
            ovInp.blur();
          }
        }
      });

      clientsEl.addEventListener('click', e => {
        const clearOvBtn = e.target.closest('button[data-sb-clear-ov]');
        if (clearOvBtn) {
          const pid = String(clearOvBtn.getAttribute('data-sb-clear-ov') || '');
          if (pid) updateProfileOverride(pid, { maxPriceMillion: null });
          return;
        }
        const scanBtn = e.target.closest('button[data-sb-scan]');
        if (scanBtn) {
          const pid = String(scanBtn.getAttribute('data-sb-scan') || '');
          if (pid) triggerScan(pid);
          return;
        }
        const runBtn = e.target.closest('button[data-sb-run]');
        if (runBtn) {
          const pid = String(runBtn.getAttribute('data-sb-run') || '');
          if (pid) triggerRunOnce(pid);
          return;
        }
        const expBtn = e.target.closest('button[data-sb-expand]');
        if (expBtn) {
          const pid = String(expBtn.getAttribute('data-sb-expand') || '');
          if (!pid) return;
          if (sbExpandedIds.has(pid)) sbExpandedIds.delete(pid);
          else sbExpandedIds.add(pid);
          renderClients(true);
          return;
        }
        const pfToggleBtn = e.target.closest('button[data-sb-pf-toggle]');
        if (pfToggleBtn) {
          const pid = String(pfToggleBtn.getAttribute('data-sb-pf-toggle') || '');
          if (!pid) return;
          if (sbFilterEditorOpenIds.has(pid)) {
            sbFilterEditorOpenIds.delete(pid);
          } else {
            sbFilterEditorOpenIds.add(pid);
            const prof = (sbState.profiles || []).find(x => String(x.profileId) === pid);
            sbProfileFilterDrafts.set(pid, {
              filterMode: normalizeFilterMode(prof && prof.filterMode, true),
              selectedStats: normalizeStatList(prof && prof.selectedStats),
              dirty: false
            });
          }
          renderClients(true);
          return;
        }
        const pfModeBtn = e.target.closest('button[data-sb-pf-mode]');
        if (pfModeBtn) {
          const pid = String(pfModeBtn.getAttribute('data-sb-pid') || '');
          const rawMode = pfModeBtn.getAttribute('data-sb-pf-mode');
          const draft = ensureProfileFilterDraft(pid);
          draft.filterMode = rawMode === 'inherit' ? null : normalizeFilterMode(rawMode, true);
          draft.dirty = true;
          renderClients(true);
          return;
        }
        const pfStatBtn = e.target.closest('button[data-sb-pf-stat]');
        if (pfStatBtn) {
          const pid = String(pfStatBtn.getAttribute('data-sb-pid') || '');
          const statId = String(pfStatBtn.getAttribute('data-sb-pf-stat') || '');
          if (!pid || !statId) return;
          const draft = ensureProfileFilterDraft(pid);
          const idx = draft.selectedStats.indexOf(statId);
          if (idx >= 0) draft.selectedStats.splice(idx, 1);
          else draft.selectedStats.push(statId);
          draft.dirty = true;
          renderClients(true);
          return;
        }
        const pfClearBtn = e.target.closest('button[data-sb-pf-clear]');
        if (pfClearBtn) {
          const pid = String(pfClearBtn.getAttribute('data-sb-pf-clear') || '');
          const draft = ensureProfileFilterDraft(pid);
          draft.selectedStats = [];
          draft.dirty = true;
          renderClients(true);
          return;
        }
        const pfSaveBtn = e.target.closest('button[data-sb-pf-save]');
        if (pfSaveBtn) {
          const pid = String(pfSaveBtn.getAttribute('data-sb-pf-save') || '');
          const draft = ensureProfileFilterDraft(pid);
          saveProfileFilter(pid, draft.filterMode, draft.selectedStats);
        }
      });
    }

    const histToggle = container.querySelector('#sb-history-toggle');
    if (histToggle) {
      histToggle.addEventListener('click', () => {
        sbHistoryCollapsed = !sbHistoryCollapsed;
        renderHistory();
      });
    }
  }

  function ensureProfileFilterDraft(pid) {
    let draft = sbProfileFilterDrafts.get(pid);
    if (!draft) {
      const prof = (sbState.profiles || []).find(x => String(x.profileId) === pid);
      draft = {
        filterMode: normalizeFilterMode(prof && prof.filterMode, true),
        selectedStats: normalizeStatList(prof && prof.selectedStats),
        dirty: false
      };
      sbProfileFilterDrafts.set(pid, draft);
    }
    return draft;
  }

  // ------------------------------------------------------------------ network
  function applyResponse(j) {
    if (!j || typeof j !== 'object') return;
    const payload = j.state && typeof j.state === 'object' ? j.state : j;
    sbState.loaded = true;
    if (payload.settings && typeof payload.settings === 'object') {
      sbState.settings = Object.assign({}, sbState.settings, payload.settings);
    } else if (j.settings && typeof j.settings === 'object') {
      sbState.settings = Object.assign({}, sbState.settings, j.settings);
    }
    if (payload.summary && typeof payload.summary === 'object') {
      sbState.summary = Object.assign({}, sbState.summary, payload.summary);
    }
    if (payload.statGroups !== undefined) sbState.statGroups = payload.statGroups;
    if (payload.discoveredStats !== undefined) sbState.discoveredStats = payload.discoveredStats;
    if (Array.isArray(payload.clients)) sbState.profiles = payload.clients;
    else if (Array.isArray(payload.profiles)) sbState.profiles = payload.profiles;
    if (Array.isArray(payload.history)) sbState.history = payload.history;

    if (!sbSettingsDirty) {
      draftFilterMode = normalizeFilterMode(sbState.settings.filterMode);
      draftSelectedStats = normalizeStatList(sbState.settings.selectedStats);
    }
  }

  function notifyBadgeChanged() {
    try {
      window.dispatchEvent(new CustomEvent('pm:stone-book-updated', { detail: getBadgeSummary() }));
    } catch (_) {}
  }

  async function fetchData(isBackground = false) {
    try {
      const res = await fetch(API);
      const j = await res.json();
      if (!j || !j.success) return;
      applyResponse(j);
      notifyBadgeChanged();
      if (mounted && active) renderAll(!isBackground);
    } catch (err) {
      if (!isBackground) console.warn('[StoneBook] fetch error:', err);
    }
  }

  async function saveSettings(silent) {
    if (!container) return;
    if (sbSavingSettings) {
      sbPendingSave = true;
      return;
    }

    const maxPriceInp = container.querySelector('#sb-max-price-m');
    const reserveInp = container.querySelector('#sb-reserve-zeny');
    const cooldownInp = container.querySelector('#sb-cooldown-sec');
    const tierSel = container.querySelector('#sb-bag-max-tier');
    const depositBagCb = container.querySelector('#sb-deposit-bag');
    const world3Cb = container.querySelector('#sb-include-world3');

    const rawM = Number(maxPriceInp ? maxPriceInp.value : sbState.settings.maxPriceMillion);
    const maxPriceMillion = Number.isFinite(rawM) && rawM > 0 ? Math.min(500, Math.max(0.001, rawM)) : 0.5;
    const rawReserve = Number(reserveInp ? reserveInp.value : sbState.settings.reserveZeny);
    const reserveZeny = Number.isFinite(rawReserve) && rawReserve >= 0 ? Math.round(rawReserve) : 0;
    const rawCd = Number(cooldownInp ? cooldownInp.value : sbState.settings.buyCooldownSec);
    const buyCooldownSec = Number.isFinite(rawCd) ? Math.min(3600, Math.max(5, Math.round(rawCd))) : 20;

    const payload = {
      maxPriceMillion,
      reserveZeny,
      buyCooldownSec,
      bagMaxTier: tierSel ? String(tierSel.value || 'common') : 'common',
      depositExistingInBag: depositBagCb ? !!depositBagCb.checked : true,
      includeWorld3: world3Cb ? !!world3Cb.checked : true,
      filterMode: normalizeFilterMode(draftFilterMode),
      selectedStats: normalizeStatList(draftSelectedStats)
    };

    sbSavingSettings = true;
    const saveBtn = container.querySelector('#sb-save-btn');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '⏳ กำลังบันทึก...';
    }
    try {
      const res = await fetch(API + '/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const j = await res.json();
      if (j && j.success) {
        if (!sbPendingSave) {
          sbSettingsDirty = false;
          sbLastSaveText = `บันทึกแล้ว ${fmtTimeClock(Date.now())}`;
        }
        applyResponse(j);
        notifyBadgeChanged();
        renderAll(true);
        if (!silent) toast(`บันทึกตั้งค่าสมุดศิลาแล้ว (เพดาน ${fmtM(maxPriceMillion)}M z)`, 'success');
      } else {
        toast((j && j.error) || 'บันทึกตั้งค่าศิลาไม่สำเร็จ', 'error');
      }
    } catch (e) {
      toast('บันทึกตั้งค่าศิลาไม่สำเร็จ: ' + e.message, 'error');
    } finally {
      sbSavingSettings = false;
      const b2 = container && container.querySelector('#sb-save-btn');
      if (b2) {
        b2.disabled = false;
        b2.textContent = '💾 บันทึกตั้งค่า';
      }
      if (sbPendingSave) {
        sbPendingSave = false;
        saveSettings(true);
      }
    }
  }

  async function toggleProfile(profileId, enabled) {
    try {
      const body = { profileId, enabled: !!enabled };
      if (profileId === '*') body.onlyOnline = sbOnlineOnly;
      const res = await fetch(API + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const j = await res.json();
      if (j && j.success) {
        applyResponse(j);
        notifyBadgeChanged();
        renderAll(true);
        if (profileId === '*') {
          toast(`${enabled ? 'เปิด' : 'ปิด'}ซื้อศิลายัดสมุด${sbOnlineOnly ? 'ทุกจอออนไลน์' : 'ทุกจอ'}แล้ว`, 'success');
        }
      } else {
        toast((j && j.error) || 'เปลี่ยนสถานะไม่สำเร็จ', 'error');
        renderClients(true);
      }
    } catch (e) {
      toast('เปลี่ยนสถานะไม่สำเร็จ: ' + e.message, 'error');
    }
  }

  async function updateProfileOverride(profileId, patch) {
    try {
      const res = await fetch(API + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ profileId }, patch))
      });
      const j = await res.json();
      if (j && j.success) {
        applyResponse(j);
        notifyBadgeChanged();
        renderAll(true);
        if (Object.prototype.hasOwnProperty.call(patch, 'maxPriceMillion')) {
          toast(
            patch.maxPriceMillion != null
              ? `ตั้งเพดานศิลาเฉพาะจอนี้เป็น ${fmtM(patch.maxPriceMillion)}M z แล้ว`
              : 'ล้างเพดานศิลาเฉพาะจอนี้แล้ว (ใช้ค่ารวม)',
            'success'
          );
        }
      } else {
        toast((j && j.error) || 'อัปเดตการตั้งค่าเฉพาะจอไม่สำเร็จ', 'error');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    }
  }

  async function saveProfileFilter(profileId, filterMode, selectedStats) {
    const cleanMode = normalizeFilterMode(filterMode, true);
    const cleanStats = normalizeStatList(selectedStats);
    try {
      const res = await fetch(API + '/toggle', {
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
        const draft = sbProfileFilterDrafts.get(profileId);
        if (draft) draft.dirty = false;
        sbFilterEditorOpenIds.delete(profileId);
        applyResponse(j);
        notifyBadgeChanged();
        renderAll(true);
        toast(
          cleanMode === null
            ? 'ตั้งจอนี้ให้ใช้ตัวกรอง Stat ค่ากลางแล้ว'
            : cleanMode === 'all'
              ? 'ตั้งจอนี้ให้ยัดหมดทุกศิลาแล้ว'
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

  async function triggerScan(profileId) {
    if (profileId) {
      if (sbScanningIds.has(profileId)) return;
      sbScanningIds.add(profileId);
    } else {
      if (sbScanningAll) return;
      sbScanningAll = true;
    }
    const scanAllBtn = container && container.querySelector('#sb-scan-all-btn');
    if (!profileId && scanAllBtn) {
      scanAllBtn.disabled = true;
      scanAllBtn.textContent = '⏳ กำลังสแกน...';
    }
    renderClients(true);
    try {
      const res = await fetch(API + '/scan-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileId ? { profileId } : {})
      });
      const j = await res.json();
      if (j && j.success) {
        applyResponse(j);
        notifyBadgeChanged();
        toast(
          profileId
            ? 'สแกนสมุดศิลาของจอนี้เรียบร้อยแล้ว'
            : `สแกนสมุดศิลาเสร็จแล้ว ${Number(j.scannedCount || 0)} จอ`,
          'success'
        );
      } else {
        toast((j && j.error) || 'สแกนสมุดศิลาไม่สำเร็จ', 'warning');
      }
    } catch (e) {
      toast('สแกนสมุดศิลาไม่สำเร็จ: ' + e.message, 'error');
    } finally {
      if (profileId) sbScanningIds.delete(profileId);
      else sbScanningAll = false;
      const b2 = container && container.querySelector('#sb-scan-all-btn');
      if (b2) {
        b2.disabled = false;
        b2.textContent = '🔍 สแกนทุกจอ';
      }
      renderAll(true);
    }
  }

  async function triggerRunOnce(profileId) {
    if (!profileId || sbRunningIds.has(profileId)) return;
    sbRunningIds.add(profileId);
    renderClients(true);
    try {
      const res = await fetch(API + '/run-once', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId })
      });
      const j = await res.json();
      if (j && j.success) {
        applyResponse(j);
        notifyBadgeChanged();
        const r = j.result || {};
        const msg = r.message || (r.action && SB_ACTION_LABELS[r.action]) || 'สั่งซื้อ+ยัดศิลา 1 รอบเรียบร้อยแล้ว';
        toast(msg, r.error ? 'warning' : 'success');
      } else {
        if (j && j.state) applyResponse(j);
        toast((j && (j.error || (j.result && j.result.error))) || 'สั่งซื้อ+ยัดศิลาไม่สำเร็จ', 'warning');
      }
    } catch (e) {
      toast('เกิดข้อผิดพลาด: ' + e.message, 'error');
    } finally {
      sbRunningIds.delete(profileId);
      renderAll(true);
    }
  }

  // ------------------------------------------------------------------ rendering
  function syncBulkLabels() {
    if (!container) return;
    const enBtn = container.querySelector('#sb-enable-all-btn');
    const disBtn = container.querySelector('#sb-disable-all-btn');
    if (enBtn) enBtn.textContent = sbOnlineOnly ? '✅ เปิดจอออนไลน์' : '✅ เปิดทุกจอ';
    if (disBtn) disBtn.textContent = sbOnlineOnly ? '⛔ ปิดจอออนไลน์' : '⛔ ปิดทุกจอ';
  }

  function updateSaveStatus() {
    if (!container) return;
    const el = container.querySelector('#sb-save-status');
    if (!el) return;
    el.textContent = sbSettingsDirty ? 'ยังไม่บันทึก' : sbLastSaveText;
    el.classList.toggle('is-dirty', sbSettingsDirty);
  }

  function updatePricePreview() {
    if (!container) return;
    const inp = container.querySelector('#sb-max-price-m');
    const preview = container.querySelector('#sb-max-price-preview');
    const val = Number(inp ? inp.value : sbState.settings.maxPriceMillion);
    if (preview) {
      preview.textContent = Number.isFinite(val) && val > 0
        ? `= ${Math.round(val * 1000000).toLocaleString('th-TH')} z`
        : '= — z';
    }
    container.querySelectorAll('#sb-price-presets .sb-preset-chip').forEach(btn => {
      const pv = Number(btn.getAttribute('data-sb-preset'));
      btn.classList.toggle('on', Number.isFinite(val) && Math.abs(val - pv) < 0.0001);
    });
  }

  function renderGlobalFilterControls() {
    if (!container) return;
    const mode = normalizeFilterMode(draftFilterMode);
    container.querySelectorAll('#sb-filter-mode-group .sb-seg-btn').forEach(btn => {
      const on = btn.getAttribute('data-sb-filter-mode') === mode;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const wrap = container.querySelector('#sb-stat-filter-wrap');
    if (wrap) wrap.hidden = mode !== 'stats';

    const selTxt = container.querySelector('#sb-stat-selected-txt');
    const clearBtn = container.querySelector('#sb-clear-stats-btn');
    const warnEl = container.querySelector('#sb-stat-warn');
    const host = container.querySelector('#sb-stat-chips-host');

    const count = draftSelectedStats.length;
    if (selTxt) selTxt.textContent = `เลือกแล้ว ${count} Stat`;
    if (clearBtn) clearBtn.disabled = count === 0;
    if (warnEl) warnEl.hidden = !(mode === 'stats' && count === 0);
    if (host && mode === 'stats') {
      const html = renderStatChipsHtml(draftSelectedStats, 'data-sb-stat');
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(host, html);
      else host.innerHTML = html;
    }
  }

  function syncSettingsInputs(force = false) {
    if (!container) return;
    const card = container.querySelector('#sb-settings-card');
    if (!card) return;
    if (!force && (sbSettingsDirty || (window.PmUiGuard && window.PmUiGuard.isInteracting(card)))) {
      renderGlobalFilterControls();
      updateSaveStatus();
      return;
    }

    const s = sbState.settings || {};
    const maxPriceInp = container.querySelector('#sb-max-price-m');
    const reserveInp = container.querySelector('#sb-reserve-zeny');
    const cooldownInp = container.querySelector('#sb-cooldown-sec');
    const tierSel = container.querySelector('#sb-bag-max-tier');
    const depositBagCb = container.querySelector('#sb-deposit-bag');
    const world3Cb = container.querySelector('#sb-include-world3');
    const onlineOnlyCb = container.querySelector('#sb-online-only');

    if (maxPriceInp && document.activeElement !== maxPriceInp) {
      maxPriceInp.value = fmtM(s.maxPriceMillion != null ? s.maxPriceMillion : 0.5);
    }
    if (reserveInp && document.activeElement !== reserveInp) {
      reserveInp.value = String(Math.max(0, Math.round(Number(s.reserveZeny != null ? s.reserveZeny : 200000))));
    }
    if (cooldownInp && document.activeElement !== cooldownInp) {
      cooldownInp.value = String(Math.max(5, Math.round(Number(s.buyCooldownSec != null ? s.buyCooldownSec : 20))));
    }
    if (tierSel && document.activeElement !== tierSel) {
      tierSel.value = s.bagMaxTier || 'common';
    }
    if (depositBagCb) depositBagCb.checked = s.depositExistingInBag !== false;
    if (world3Cb) world3Cb.checked = s.includeWorld3 !== false;
    if (onlineOnlyCb) onlineOnlyCb.checked = sbOnlineOnly;

    if (!sbSettingsDirty) {
      draftFilterMode = normalizeFilterMode(s.filterMode);
      draftSelectedStats = normalizeStatList(s.selectedStats);
    }

    updatePricePreview();
    syncBulkLabels();
    renderGlobalFilterControls();
    updateSaveStatus();
  }

  function renderSummary() {
    if (!container) return;
    const sum = sbState.summary || {};
    const profiles = Array.isArray(sbState.profiles) ? sbState.profiles : [];
    const totalProfiles = profiles.length;
    const enabledCount = Number(sum.enabledCount) || 0;
    const onlineCount = Number(sum.onlineCount) || 0;
    const totalBought = Number(sum.totalBought) || 0;
    const totalDeposited = Number(sum.totalDeposited) || 0;
    const totalSpent = Number(sum.totalSpent) || 0;
    const totalCatalog = Number(sum.totalCatalogStones || sum.totalStones) || 0;
    const totalFamilies = Number(sum.totalFamilies) || 0;

    const elEn = container.querySelector('#sb-sum-enabled');
    const elOn = container.querySelector('#sb-sum-online');
    const elBo = container.querySelector('#sb-sum-bought');
    const elDe = container.querySelector('#sb-sum-deposited');
    const elSp = container.querySelector('#sb-sum-spent');
    const elCa = container.querySelector('#sb-sum-catalog');

    if (elEn) elEn.textContent = `${enabledCount} / ${totalProfiles} จอ`;
    if (elOn) elOn.textContent = `ออนไลน์ ${onlineCount} จอ`;
    if (elBo) elBo.textContent = `${totalBought.toLocaleString('th-TH')} ศิลา`;
    if (elDe) elDe.textContent = `${totalDeposited.toLocaleString('th-TH')} ศิลา`;
    if (elSp) elSp.textContent = `${Math.round(totalSpent).toLocaleString('th-TH')} z`;
    if (elCa) {
      elCa.textContent = totalCatalog > 0
        ? `สมุดทั้งหมด ${totalCatalog} ศิลา${totalFamilies > 0 ? ` (${totalFamilies} ชุด)` : ''}`
        : 'สมุดทั้งหมด — ศิลา';
    }
  }

  function renderClients(force = true) {
    if (!container) return;
    const listEl = container.querySelector('#sb-clients-list');
    if (!listEl) return;
    if (!force && window.PmUiGuard && window.PmUiGuard.deferIfInteracting('sb-clients-list', listEl, () => renderClients(false))) {
      return;
    }

    const allProfiles = Array.isArray(sbState.profiles) ? sbState.profiles : [];
    const globalMaxM = Number(sbState.settings.maxPriceMillion || 0.5);
    const globalMaxZeny = Number(sbState.settings.maxPriceZeny || Math.round(globalMaxM * 1000000));
    const globalFilterMode = normalizeFilterMode(sbState.settings.filterMode);
    const globalSelectedStats = normalizeStatList(sbState.settings.selectedStats);

    let filtered = allProfiles.slice();
    if (sbOnlineOnly) filtered = filtered.filter(p => p && p.online);
    if (sbSearchQuery) {
      filtered = filtered.filter(p => {
        const hay = [p.characterName, p.charName, p.name, p.account, p.profileId].join(' ').toLowerCase();
        return hay.includes(sbSearchQuery);
      });
    }

    filtered.sort((a, b) => {
      const sa = (a.online ? 2 : 0) + (a.enabled ? 1 : 0);
      const sb = (b.online ? 2 : 0) + (b.enabled ? 1 : 0);
      if (sb !== sa) return sb - sa;
      return String(a.characterName || a.charName || a.name || '').localeCompare(String(b.characterName || b.charName || b.name || ''));
    });

    const countEl = container.querySelector('#sb-client-count');
    if (countEl) {
      countEl.textContent = sbOnlineOnly
        ? `แสดง ${filtered.length} จอออนไลน์ (ทั้งหมด ${allProfiles.length})`
        : `${filtered.length} / ${allProfiles.length} จอ`;
    }

    if (filtered.length === 0) {
      const emptyMsg = !sbState.loaded
        ? 'กำลังโหลดข้อมูลสมุดศิลา...'
        : sbOnlineOnly
          ? 'ไม่พบจอที่ออนไลน์อยู่ — ปิดตัวกรอง "เฉพาะจอออนไลน์" เพื่อดูทุกจอ'
          : 'ไม่พบจอที่ตรงกับเงื่อนไขการค้นหา';
      const emptyHtml = `<div class="sb-empty">${esc(emptyMsg)}</div>`;
      if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, emptyHtml);
      else listEl.innerHTML = emptyHtml;
      return;
    }

    const html = filtered.map(p => {
      const pid = String(p.profileId || '');
      const online = !!p.online;
      const inGame = p.inGame !== undefined ? !!p.inGame : online;
      const jailed = !!(p.jailed || p.inJail);
      const enabled = !!p.enabled;
      const isBusy = !!(p.inFlight || p.busy) || sbScanningIds.has(pid) || sbRunningIds.has(pid);
      const canAct = online && inGame && !jailed && !isBusy;

      const resolvedChar = p.characterName || p.charName || '';
      const charName = resolvedChar || p.name || pid;
      const subName = resolvedChar && p.name && resolvedChar !== p.name ? ` (${p.name})` : '';
      const zeny = Number(p.zeny) || 0;

      const reg = Number(p.registeredCount) || 0;
      const total = Number(p.totalStones) || 0;
      const missing = Math.max(0, Number(p.missingCount != null ? p.missingCount : total - reg));
      const families = Array.isArray(p.familiesSummary) ? p.familiesSummary : (Array.isArray(p.families) ? p.families : []);
      const famDone = Number(p.completeFamilies != null ? p.completeFamilies : p.completedFamiliesCount) || 0;
      const famTotal = Number(p.totalFamilies != null ? p.totalFamilies : (p.totalFamiliesCount != null ? p.totalFamiliesCount : families.length)) || 0;
      const pct = total > 0 ? Math.min(100, Math.round((reg / total) * 100)) : 0;

      const underLimit = Number(p.missingUnderLimitCount) || 0;
      const inBag = Number(p.bagReadyCount != null ? p.bagReadyCount : p.missingInBagCount) || 0;
      const effMaxZeny = Number(p.effectiveMaxPriceZeny) || (p.maxPriceMillion != null ? Math.round(Number(p.maxPriceMillion) * 1000000) : globalMaxZeny);
      const hasPriceOv = p.maxPriceMillion != null && Number(p.maxPriceMillion) > 0;

      const profFilterOv = normalizeFilterMode(p.filterMode, true);
      const hasFilterOv = profFilterOv === 'all' || profFilterOv === 'stats';
      const effMode = normalizeFilterMode(p.effectiveFilterMode || profFilterOv || globalFilterMode);
      const effStats = normalizeStatList(
        Array.isArray(p.effectiveSelectedStats)
          ? p.effectiveSelectedStats
          : (hasFilterOv && Array.isArray(p.selectedStats) ? p.selectedStats : globalSelectedStats)
      );
      const isFiltered = effMode === 'stats';

      const missingPreview = Array.isArray(p.missingPreview) ? p.missingPreview : [];
      const matchingCount = Number.isFinite(Number(p.filteredMissingCount))
        ? Number(p.filteredMissingCount)
        : Number.isFinite(Number(p.matchingMissingCount))
          ? Number(p.matchingMissingCount)
          : Number.isFinite(Number(p.candidateMissingCount))
            ? Number(p.candidateMissingCount)
            : missingPreview.filter(s => s && s.matchesFilter !== false).length;

      const bonusChips = fmtBonusSummary(p.bonusSummary || p.earnedStats);

      const isExpanded = sbExpandedIds.has(pid);
      const isFilterEditorOpen = sbFilterEditorOpenIds.has(pid);
      const boughtCount = Number(p.boughtCount) || 0;
      const depositedCount = Number(p.depositedCount) || 0;
      const totalSpent = Number(p.totalSpent) || 0;

      const statusBadge = !online
        ? '<span class="sb-status-pill off">ออฟไลน์</span>'
        : jailed
          ? '<span class="sb-status-pill jail">🚨 ติดคุก</span>'
          : !inGame
            ? '<span class="sb-status-pill loading">กำลังเข้าเกม</span>'
            : isBusy
              ? '<span class="sb-status-pill busy">⏳ กำลังทำงาน</span>'
              : '<span class="sb-status-pill on">ออนไลน์</span>';

      const filterBadgeLabel = formatFilterBadgeText(effMode, effStats) + (hasFilterOv ? ' (ตั้งแยก)' : '');
      const filterBadgeCls = effMode === 'stats' && effStats.length === 0
        ? 'sb-filter-badge is-warn'
        : hasFilterOv
          ? 'sb-filter-badge is-override'
          : effMode === 'stats'
            ? 'sb-filter-badge is-stat'
            : 'sb-filter-badge';

      // Per-profile filter editor panel
      let pfEditorHtml = '';
      if (isFilterEditorOpen) {
        const draft = ensureProfileFilterDraft(pid);
        const dm = draft.filterMode; // null | 'all' | 'stats'
        const ds = draft.selectedStats;
        pfEditorHtml = `
          <div class="sb-pf-editor">
            <div class="sb-pf-head">
              <span>🎯 กรอง Stat ศิลาเฉพาะจอนี้</span>
              <div class="sb-seg-group sb-seg-sm">
                <button type="button" class="sb-seg-btn${dm === null ? ' on' : ''}" data-sb-pf-mode="inherit" data-sb-pid="${esc(pid)}">ใช้ค่ากลาง</button>
                <button type="button" class="sb-seg-btn${dm === 'all' ? ' on' : ''}" data-sb-pf-mode="all" data-sb-pid="${esc(pid)}">ยัดหมด</button>
                <button type="button" class="sb-seg-btn${dm === 'stats' ? ' on' : ''}" data-sb-pf-mode="stats" data-sb-pid="${esc(pid)}">เลือกเฉพาะ Stat</button>
              </div>
            </div>
            ${dm === 'stats' ? `
              <div class="sb-stat-filter-bar">
                <span class="sb-stat-selected-txt">เลือกแล้ว ${ds.length} Stat</span>
                <button type="button" class="sb-link-clear" data-sb-pf-clear="${esc(pid)}"${ds.length === 0 ? ' disabled' : ''}>ล้างที่เลือก</button>
              </div>
              <div class="sb-pf-chips">${renderStatChipsHtml(ds, 'data-sb-pf-stat', pid)}</div>
              ${ds.length === 0 ? '<div class="sb-stat-warn">⚠️ กรุณาเลือก Stat อย่างน้อย 1 อย่าง (หากไม่เลือก บอทจะไม่ซื้อ/ไม่ยัดศิลา)</div>' : ''}
            ` : `
              <div class="sb-pf-hint">${dm === null ? `จะใช้ค่ากลาง (${esc(formatFilterBadgeText(globalFilterMode, globalSelectedStats))})` : 'จะยัดหมดทุกศิลาสำหรับจอนี้'}</div>
            `}
            <div class="sb-pf-actions">
              <button type="button" class="sb-btn-sm run" data-sb-pf-save="${esc(pid)}">💾 บันทึกตัวกรองจอนี้</button>
            </div>
          </div>
        `;
      }

      // Bonus summary chips (compact)
      const bonusHtml = bonusChips.length > 0
        ? bonusChips.slice(0, 6).map(txt => `<span class="sb-stat-chip">${esc(txt)}</span>`).join('') +
          (bonusChips.length > 6 ? `<span class="sb-stat-chip more" title="${esc(bonusChips.slice(6).join(' · '))}">+${bonusChips.length - 6}</span>` : '')
        : `<span class="sb-stat-empty">${p.lastScanAt ? 'ยังไม่มีโบนัสสะสมจากสมุดศิลา' : 'กด "สแกน" เพื่ออ่านสมุดศิลา'}</span>`;

      // Expandable detail: full bonus, families pills, missing stones
      let detailHtml = '';
      if (isExpanded) {
        const famHtml = families.length > 0
          ? `<div class="sb-families-wrap">
              <div class="sb-detail-lbl">ชุดศิลา (${famDone}/${famTotal} ชุดครบ)</div>
              <div class="sb-families-grid">
                ${families.map(f => {
                  const fReg = Number(f.registeredCount != null ? f.registeredCount : f.done) || 0;
                  const fTot = Number(f.totalCount != null ? f.totalCount : f.total) || 0;
                  const fDone = !!f.complete || (fTot > 0 && fReg >= fTot);
                  const fMatch = isFiltered && !!f.matchesFilter;
                  const tipParts = [];
                  if (f.perStoneText) tipParts.push(`ต่อศิลา: ${f.perStoneText}`);
                  if (f.setBonusText) tipParts.push(`ครบชุด: ${f.setBonusText}`);
                  const tip = tipParts.join(' | ');
                  return `
                    <div class="sb-fam-pill${fDone ? ' is-complete' : ''}${fMatch ? ' is-match' : ''}" title="${esc(tip || f.name || f.id || '')}">
                      <div class="sb-fam-top">
                        <span class="sb-fam-name">${esc(f.thai || f.name || f.id || 'ชุดศิลา')}</span>
                        <b class="sb-fam-cnt">${fReg}/${fTot}${fDone ? ' ✓' : ''}</b>
                      </div>
                      ${(f.perStoneText || f.setBonusText) ? `<div class="sb-fam-sub">${f.perStoneText ? esc(f.perStoneText) : ''}${f.perStoneText && f.setBonusText ? ' · ' : ''}${f.setBonusText ? `ครบชุด ${esc(f.setBonusText)}` : ''}</div>` : ''}
                    </div>
                  `;
                }).join('')}
              </div>
            </div>`
          : '';

        const isScanned = !!(p.scanned || p.lastScanAt);
        const emptyMissingMsg = isFiltered && isScanned && missing > 0
          ? 'ไม่มีศิลาที่ยังขาดซึ่งตรงเงื่อนไข Stat ที่เลือก'
          : missing > 0
            ? 'กด "สแกน" เพื่อโหลดรายการศิลาที่ยังขาด'
            : 'ครบสมุดแล้วหรือยังไม่ได้สแกน';
        const missingHeading = isFiltered
          ? `ศิลาที่ยังขาดตรงเงื่อนไข (${matchingCount} / ${missing})`
          : `ศิลาที่ยังขาด (${missingPreview.length > 0 ? missingPreview.length : missing})`;

        const missingRowsHtml = missingPreview.length > 0
          ? `<div class="sb-missing-box">
              ${missingPreview.map(st => {
                const lp = Number(st.lowestPrice) || 0;
                const stInBag = !!st.inBag;
                const onCd = !!st.onCooldown || !!st.cooldown;
                const stUnder = lp > 0 && (st.underLimit === true || lp <= effMaxZeny);
                const matches = !isFiltered || st.matchesFilter !== false;
                let priceBadge = '<span class="sb-m-price none">ไม่มีราคาตลาด</span>';
                if (stInBag) priceBadge = '<span class="sb-m-price bag">📦 มีในกระเป๋า</span>';
                else if (onCd) priceBadge = '<span class="sb-m-price cd">⏳ พักเช็ค</span>';
                else if (stUnder) priceBadge = `<span class="sb-m-price ok">🟢 ${fmt(lp)} z</span>`;
                else if (lp > 0) priceBadge = `<span class="sb-m-price high">${fmt(lp)} z</span>`;
                const famTag = st.familyThai || st.familyName || st.familyId
                  ? `<span class="sb-fam-tag">${esc(st.familyThai || st.familyName || st.familyId)}</span>`
                  : '';
                const missTag = isFiltered && !matches ? '<span class="sb-nomatch-tag">ไม่ตรง Stat</span>' : '';
                return `
                  <div class="sb-missing-row${stInBag ? ' is-bag' : stUnder ? ' is-ok' : ''}${!matches ? ' is-dim' : ''}">
                    <div class="sb-m-name">
                      <span>${esc(st.thai || st.name || st.id || '—')}</span>
                      ${famTag}
                      ${missTag}
                    </div>
                    <div class="sb-m-bonus" title="${esc(st.bonusText || '')}">${esc(st.bonusText || '—')}</div>
                    <div class="sb-m-price-col">${priceBadge}</div>
                  </div>
                `;
              }).join('')}
            </div>`
          : `<div class="sb-missing-box"><div class="sb-missing-empty">${esc(emptyMissingMsg)}</div></div>`;

        const fullBonusHtml = bonusChips.length > 0
          ? `<div class="sb-bonus-full"><span class="sb-detail-lbl">โบนัสสะสมจากสมุดศิลา:</span> ${bonusChips.map(txt => `<span class="sb-stat-chip">${esc(txt)}</span>`).join('')}</div>`
          : '';

        detailHtml = `<div class="sb-detail-pane">${fullBonusHtml}${famHtml}<div class="sb-detail-lbl">${esc(missingHeading)}</div>${missingRowsHtml}</div>`;
      }

      const actionLine = p.lastError
        ? `<div class="sb-last-line err">⚠️ ${esc(p.lastError)}</div>`
        : p.lastAction
          ? `<div class="sb-last-line ok">💬 ${esc(p.lastAction)}${p.lastActionAt ? ` <small>(${esc(relTime(p.lastActionAt))})</small>` : ''}</div>`
          : '';

      const scanLabel = sbScanningIds.has(pid) ? '⏳ สแกน...' : '🔍 สแกน';
      const runLabel = sbRunningIds.has(pid) ? '⏳ กำลังทำ...' : '⚡ รัน 1 รอบ';

      return `
        <article class="sb-client-card${enabled ? ' is-enabled' : ''}${online ? ' is-online' : ' is-offline'}" data-sb-pid="${esc(pid)}">
          <div class="sb-cc-top">
            <span class="sb-dot${online ? ' on' : ''}"></span>
            <div class="sb-cc-title">
              <div class="sb-cc-name-row">
                <b class="sb-cc-name">${esc(charName)}<span class="sb-cc-sub">${esc(subName)}</span></b>
                ${statusBadge}
              </div>
              <div class="sb-cc-meta">
                <span>💰 <b>${Math.round(zeny).toLocaleString('th-TH')}</b> z</span>
                ${hasPriceOv ? `<span class="sb-ov-badge">เพดานจอนี้ ${esc(fmtM(p.maxPriceMillion))}M</span>` : `<span class="sb-global-badge">ใช้เพดานรวม ${esc(fmtM(globalMaxM))}M</span>`}
                <span class="${filterBadgeCls}">${esc(filterBadgeLabel)}</span>
              </div>
            </div>
            <label class="cb-switch sb-switch" title="${enabled ? 'ปิดระบบซื้อศิลายัดสมุดสำหรับจอนี้' : 'เปิดระบบซื้อศิลายัดสมุดสำหรับจอนี้'}">
              <input type="checkbox" data-sb-toggle="${esc(pid)}"${enabled ? ' checked' : ''}>
              <span class="cb-switch-track"><span class="cb-switch-thumb"></span></span>
            </label>
          </div>

          <div class="sb-progress-wrap">
            <div class="sb-progress-head">
              <span>ยัดแล้ว <b>${reg}/${total}</b> ศิลา${famTotal > 0 ? ` (ครบ <b>${famDone}/${famTotal}</b> ชุด)` : ''} · ${pct}%</span>
              <span class="sb-prog-chips">
                ${isFiltered ? `<span class="sb-pchip match">ตรงเงื่อนไข ${matchingCount} ศิลา</span>` : ''}
                <span class="sb-pchip miss">ขาด ${missing}</span>
                ${underLimit > 0 ? `<span class="sb-pchip ready">พร้อมซื้อ ${underLimit}</span>` : ''}
                ${inBag > 0 ? `<span class="sb-pchip bag">ในกระเป๋า ${inBag}</span>` : ''}
              </span>
            </div>
            <div class="sb-progress-bar"><div class="sb-progress-fill" style="width:${pct}%"></div></div>
          </div>

          <div class="sb-stats-row">${bonusHtml}</div>

          <div class="sb-cc-controls">
            <label class="sb-ov-wrap" title="ตั้งเพดานราคาสูงสุดเฉพาะจอนี้ (เว้นว่างเพื่อใช้ค่ารวม)">
              <span>เพดาน</span>
              <input type="number" class="sb-ov-inp${hasPriceOv ? ' is-set' : ''}" data-sb-override="${esc(pid)}" step="0.01" min="0.001" max="500" placeholder="${esc(fmtM(globalMaxM))}" value="${hasPriceOv ? esc(fmtM(p.maxPriceMillion)) : ''}">
              <span>M</span>
            </label>
            ${hasPriceOv ? `<button type="button" class="sb-ov-clear" data-sb-clear-ov="${esc(pid)}" title="ล้างเพดานเฉพาะจอ กลับไปใช้ค่ารวม">✕</button>` : ''}
            <button type="button" class="sb-btn-sm pf${isFilterEditorOpen ? ' on' : ''}" data-sb-pf-toggle="${esc(pid)}">🎯 กรอง Stat</button>
            <button type="button" class="sb-btn-sm scan" data-sb-scan="${esc(pid)}"${!canAct ? ' disabled' : ''}>${scanLabel}</button>
            <button type="button" class="sb-btn-sm run" data-sb-run="${esc(pid)}"${!canAct ? ' disabled' : ''}>${runLabel}</button>
            <button type="button" class="sb-btn-sm expand${isExpanded ? ' on' : ''}" data-sb-expand="${esc(pid)}">📋 ชุด/ขาด (${missing})</button>
          </div>

          ${pfEditorHtml}
          ${detailHtml}

          <div class="sb-cc-foot">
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

  function renderHistory() {
    if (!container) return;
    const titleEl = container.querySelector('#sb-history-title');
    const arrowEl = container.querySelector('#sb-history-arrow');
    const listEl = container.querySelector('#sb-history-list');
    const history = Array.isArray(sbState.history) ? sbState.history : [];

    if (titleEl) titleEl.textContent = `📜 ประวัติการซื้อ & ยัดศิลาล่าสุด (${history.length})`;
    if (arrowEl) arrowEl.textContent = sbHistoryCollapsed ? '▶' : '▼';
    if (!listEl) return;
    listEl.hidden = sbHistoryCollapsed;
    if (sbHistoryCollapsed) return;

    if (history.length === 0) {
      const emptyHtml = '<div class="sb-history-empty">ยังไม่มีประวัติการซื้อหรือยัดศิลา</div>';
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
      const itemName = h.stoneName || h.stoneThai || h.stoneId || '';
      return `
        <div class="sb-hist-item">
          <span class="sb-hist-time">${esc(fmtTimeClock(h.ts))}</span>
          <span class="sb-hist-badge ${badgeCls}">${esc(badgeTxt)}</span>
          <span class="sb-hist-main">
            <b>${esc(h.charName || h.profileId || '—')}</b>
            · ${esc(itemName || '—')}
            ${(h.familyThai || h.familyName) ? `<small class="sb-hist-fam">[${esc(h.familyThai || h.familyName)}]</small>` : ''}
            ${h.bonusText ? `<small class="sb-hist-bonus">(${esc(h.bonusText)})</small>` : ''}
            ${h.message && !itemName ? `<small>${esc(h.message)}</small>` : ''}
          </span>
          <span class="sb-hist-price">${price > 0 ? `${fmt(price)} z` : '—'}</span>
        </div>
      `;
    }).join('');

    if (window.PmUiGuard) window.PmUiGuard.setHtmlIfChanged(listEl, html);
    else listEl.innerHTML = html;
  }

  function renderAll(force = true) {
    if (!mounted) return;
    renderSummary();
    syncSettingsInputs(force);
    renderClients(force);
    renderHistory();
  }

  // ------------------------------------------------------------------ lifecycle
  function startPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (drawerOpen && active) fetchData(true);
    }, 6000);
  }

  function stopPoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function ensureBgPoll() {
    if (bgPollTimer) return;
    bgPollTimer = setInterval(() => {
      if (!drawerOpen) fetchData(true);
    }, 30000);
  }

  function getBadgeSummary() {
    const sum = sbState.summary || {};
    const profiles = Array.isArray(sbState.profiles) ? sbState.profiles : [];
    const enabledCount = Number(sum.enabledCount) || 0;
    const onlineCount = Number(sum.onlineCount) || 0;
    const readyCount = profiles.reduce((acc, p) => {
      if (!p || !p.enabled || !p.online) return acc;
      return acc + Number(p.missingUnderLimitCount || 0) + Number(p.bagReadyCount != null ? p.bagReadyCount : (p.missingInBagCount || 0));
    }, 0);
    return { enabledCount, onlineCount, readyCount };
  }

  const StoneBookUI = {
    CANONICAL_PRIMARY_STATS,
    CANONICAL_SECONDARY_STATS,
    mount,
    refresh: fetchData,
    getBadgeSummary,
    onActivate() {
      active = true;
      mount();
      fetchData(false);
      startPoll();
      ensureBgPoll();
    },
    onDeactivate() {
      active = false;
      stopPoll();
    },
    onDrawerOpen() {
      drawerOpen = true;
      mount();
      if (active) {
        fetchData(false);
        startPoll();
      } else {
        fetchData(true);
      }
      ensureBgPoll();
    },
    onDrawerClose() {
      drawerOpen = false;
      stopPoll();
    }
  };

  window.StoneBookUI = StoneBookUI;

  // Warm initial badge state silently once DOM is ready
  const bootWarm = () => {
    setTimeout(() => {
      fetchData(true);
      ensureBgPoll();
    }, 2200);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootWarm);
  } else {
    bootWarm();
  }
})();
