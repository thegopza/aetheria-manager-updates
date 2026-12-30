/* manager/public/aether_ticket_ui.js — Auto-Buy Aether Ticket 100M UI (Zeny tab) */
(function () {
  'use strict';

  const TICKET_UNIT_M = 100;
  const TICKET_UNIT_ZENY = 100000000;
  const POLL_INTERVAL_MS = 8000;
  const LS_ONLINE_ONLY_KEY = 'pelican_at_online_only';
  const TRIGGER_PRESETS = [110, 150, 200, 300, 500, 1000, 1500];
  const KEEP_PRESETS = [0, 10, 20, 50, 100];

  let latestData = null;
  let initialized = false;
  let pollTimer = null;
  let fetching = false;
  let lastError = null;
  let globalDirty = false;
  let needsFullRender = false;
  const dirtyRowProfiles = new Set();

  function getApiBase() {
    return (typeof window.API_BASE === 'string' && window.API_BASE) ? window.API_BASE : '';
  }

  function esc(val) {
    if (typeof window.escapeHTML === 'function') return window.escapeHTML(String(val == null ? '' : val));
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, type) {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type || 'info');
    }
  }

  function fmtZeny(val) {
    const n = Math.max(0, Math.floor(Number(val) || 0));
    return n.toLocaleString('en-US') + ' z';
  }

  function fmtM(val) {
    const n = Number(val) || 0;
    if (Number.isInteger(n)) return n.toLocaleString('en-US');
    return n.toFixed(1).replace(/\.0$/, '');
  }

  function loadOnlineOnly() {
    try {
      const v = localStorage.getItem(LS_ONLINE_ONLY_KEY);
      if (v === null) return true;
      return v === 'true';
    } catch (e) {
      return true;
    }
  }

  function saveOnlineOnly(val) {
    try {
      localStorage.setItem(LS_ONLINE_ONLY_KEY, val ? 'true' : 'false');
    } catch (e) {}
  }

  function computeMath(triggerM, keepM) {
    const trigger = Math.max(TICKET_UNIT_M, Math.min(2000, Math.round(Number(triggerM) || 150)));
    const rawKeep = Math.max(0, Math.min(1900, Math.round(Number.isFinite(Number(keepM)) ? Number(keepM) : 0)));
    const maxAllowedKeep = Math.max(0, trigger - TICKET_UNIT_M);
    const effectiveKeep = Math.min(rawKeep, maxAllowedKeep);
    const spendable = Math.max(0, trigger - effectiveKeep);
    const qty = Math.floor(spendable / TICKET_UNIT_M);
    const spent = qty * TICKET_UNIT_M;
    const leftover = Math.max(0, trigger - spent);
    const capped = rawKeep > maxAllowedKeep;
    return { trigger, rawKeep, effectiveKeep, qty, spent, leftover, capped };
  }

  function isZenyTabVisible() {
    const pane = document.querySelector('.tab-pane[data-pane="zeny"]');
    return Boolean(pane && pane.classList.contains('active'));
  }

  function injectStyles() {
    if (document.getElementById('at-ui-style')) return;
    const style = document.createElement('style');
    style.id = 'at-ui-style';
    style.textContent = `
      #zeny-aether-ticket-card {
        margin-bottom: 14px;
        border: 1px solid rgba(245, 158, 11, 0.42);
        background: linear-gradient(145deg, rgba(15, 23, 42, 0.94), rgba(45, 28, 8, 0.52));
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(251, 191, 36, 0.14);
      }
      .at-summary-pills {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .at-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        font-weight: 700;
        padding: 3px 10px;
        border-radius: 99px;
        border: 1px solid rgba(251, 191, 36, 0.35);
        background: rgba(15, 23, 42, 0.72);
        color: #fde68a;
        white-space: nowrap;
      }
      .at-pill.is-green {
        border-color: rgba(52, 211, 153, 0.42);
        color: #6ee7b7;
        background: rgba(6, 78, 59, 0.32);
      }
      .at-pill.is-amber {
        border-color: rgba(251, 191, 36, 0.52);
        color: #fde047;
        background: rgba(120, 53, 15, 0.38);
      }
      .at-pill.is-sky {
        border-color: rgba(56, 189, 248, 0.4);
        color: #7dd3fc;
        background: rgba(12, 74, 110, 0.32);
      }
      .at-global-bar {
        margin-top: 10px;
        padding: 11px 12px;
        border-radius: 10px;
        border: 1px solid rgba(251, 191, 36, 0.22);
        background: rgba(2, 6, 23, 0.52);
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .at-global-fields {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
        gap: 10px;
      }
      .at-field-group {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .at-field-label-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .at-field-label {
        font-size: 12px;
        font-weight: 700;
        color: #fef3c7;
      }
      .at-num-input {
        width: 96px;
        padding: 4px 8px;
        border-radius: 6px;
        border: 1px solid rgba(251, 191, 36, 0.45);
        background: rgba(15, 23, 42, 0.92);
        color: #fde047;
        font-family: var(--font-mono, ui-monospace, monospace);
        font-size: 12.5px;
        font-weight: 700;
        text-align: right;
      }
      .at-num-input:focus {
        outline: none;
        border-color: #fbbf24;
        box-shadow: 0 0 0 2px rgba(251, 191, 36, 0.2);
      }
      .at-chips-row {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
      }
      .at-preset-chip {
        padding: 2px 7px;
        border-radius: 99px;
        border: 1px solid rgba(251, 191, 36, 0.28);
        background: rgba(30, 41, 59, 0.75);
        color: #e2e8f0;
        font-size: 10.5px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.14s ease;
      }
      .at-preset-chip:hover {
        border-color: #fbbf24;
        color: #fef08a;
        background: rgba(120, 53, 15, 0.45);
      }
      .at-preset-chip.is-active {
        border-color: #fbbf24;
        background: rgba(245, 158, 11, 0.28);
        color: #fef08a;
      }
      .at-preview-line {
        font-size: 11.5px;
        color: #fde68a;
        background: rgba(245, 158, 11, 0.1);
        border: 1px solid rgba(245, 158, 11, 0.26);
        border-radius: 7px;
        padding: 6px 10px;
        line-height: 1.45;
      }
      .at-actions-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
      }
      .at-autotrip-label {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        cursor: pointer;
        font-size: 12px;
        font-weight: 600;
        color: #f8fafc;
      }
      .at-autotrip-label input {
        width: 15px;
        height: 15px;
        accent-color: #f59e0b;
        cursor: pointer;
      }
      .at-autotrip-hint {
        font-size: 11px;
        color: #94a3b8;
        font-weight: 400;
      }
      .at-btn-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .at-btn-gold {
        background: linear-gradient(135deg, #d97706, #b45309);
        border: 1px solid rgba(251, 191, 36, 0.65);
        color: #fff;
        font-weight: 700;
      }
      .at-btn-gold:hover {
        background: linear-gradient(135deg, #f59e0b, #d97706);
      }
      .at-filter-bar {
        margin-top: 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .at-search-input {
        flex: 1;
        min-width: 190px;
        max-width: 340px;
        padding: 5px 10px;
        border-radius: 7px;
        border: 1px solid rgba(148, 163, 184, 0.3);
        background: rgba(2, 6, 23, 0.72);
        color: #f8fafc;
        font-size: 12px;
      }
      .at-search-input:focus {
        outline: none;
        border-color: #fbbf24;
      }
      .at-clients-list {
        margin-top: 8px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        max-height: 390px;
        overflow-y: auto;
        padding-right: 2px;
      }
      .at-client-row {
        display: grid;
        grid-template-columns: minmax(190px, 1.35fr) minmax(135px, 0.95fr) minmax(175px, 1fr) minmax(115px, 0.75fr) auto;
        align-items: center;
        gap: 8px;
        padding: 7px 10px;
        border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.18);
        background: rgba(15, 23, 42, 0.72);
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .at-client-row.is-enabled {
        border-color: rgba(245, 158, 11, 0.38);
        background: rgba(30, 24, 12, 0.56);
      }
      .at-client-row.is-ready {
        border-color: rgba(52, 211, 153, 0.5);
        background: rgba(6, 46, 36, 0.45);
      }
      .at-client-row.is-offline {
        opacity: 0.68;
      }
      .at-row-ident {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .at-row-check {
        width: 16px;
        height: 16px;
        accent-color: #f59e0b;
        cursor: pointer;
        flex-shrink: 0;
      }
      .at-row-names {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      .at-row-name-line {
        display: flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
      }
      .at-row-profile {
        font-size: 12px;
        font-weight: 700;
        color: #f8fafc;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .at-row-char {
        font-size: 11px;
        color: #94a3b8;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .at-state-dot {
        font-size: 10px;
        font-weight: 700;
        padding: 1px 6px;
        border-radius: 99px;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .at-state-dot.on { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; border: 1px solid rgba(52, 211, 153, 0.35); }
      .at-state-dot.off { background: rgba(100, 116, 139, 0.2); color: #94a3b8; border: 1px solid rgba(148, 163, 184, 0.25); }
      .at-state-dot.jail { background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.4); }
      .at-row-wallet {
        display: flex;
        flex-direction: column;
        gap: 1px;
        font-family: var(--font-mono, ui-monospace, monospace);
      }
      .at-row-zeny {
        font-size: 12px;
        font-weight: 700;
        color: #fde047;
      }
      .at-row-tickets {
        font-size: 11px;
        color: #fcd34d;
      }
      .at-row-overrides {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: nowrap;
      }
      .at-ovr-field {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        font-size: 10.5px;
        color: #cbd5e1;
      }
      .at-ovr-input {
        width: 58px;
        padding: 2px 5px;
        border-radius: 5px;
        border: 1px solid rgba(148, 163, 184, 0.32);
        background: rgba(2, 6, 23, 0.85);
        color: #fef08a;
        font-family: var(--font-mono, ui-monospace, monospace);
        font-size: 11px;
        text-align: right;
      }
      .at-ovr-input::placeholder {
        color: #64748b;
      }
      .at-ovr-input:focus {
        outline: none;
        border-color: #fbbf24;
      }
      .at-row-status {
        font-size: 10.5px;
        font-weight: 700;
        padding: 3px 8px;
        border-radius: 99px;
        text-align: center;
        white-space: nowrap;
      }
      .at-row-status.buying { background: rgba(56, 189, 248, 0.2); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.45); }
      .at-row-status.ready { background: rgba(16, 185, 129, 0.22); color: #6ee7b7; border: 1px solid rgba(52, 211, 153, 0.45); }
      .at-row-status.waiting { background: rgba(245, 158, 11, 0.16); color: #fde68a; border: 1px solid rgba(251, 191, 36, 0.35); }
      .at-row-status.off { background: rgba(71, 85, 105, 0.24); color: #94a3b8; border: 1px solid rgba(148, 163, 184, 0.22); }
      .at-row-status.err { background: rgba(239, 68, 68, 0.2); color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.42); }
      .at-empty {
        text-align: center;
        padding: 18px 12px;
        color: #94a3b8;
        font-size: 12px;
        border: 1px dashed rgba(148, 163, 184, 0.25);
        border-radius: 8px;
      }
      @media (max-width: 980px) {
        .at-client-row {
          grid-template-columns: 1fr 1fr;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function renderShell() {
    const card = document.getElementById('zeny-aether-ticket-card');
    if (!card || initialized) return false;
    initialized = true;
    injectStyles();

    const triggerChipsHtml = TRIGGER_PRESETS.map(v =>
      `<button type="button" class="at-preset-chip" data-at-trigger-preset="${v}">${v}M</button>`
    ).join('');
    const keepChipsHtml = KEEP_PRESETS.map(v =>
      `<button type="button" class="at-preset-chip" data-at-keep-preset="${v}">${v}M</button>`
    ).join('');

    card.innerHTML = `
      <div class="zst-header-row" style="flex-wrap: wrap; gap: 10px;">
        <div class="zst-title-wrap">
          <span class="zst-badge-icon" style="background: rgba(245, 158, 11, 0.2); border-color: rgba(251, 191, 36, 0.5);">🎫</span>
          <div>
            <div class="zst-title" style="color: #fef3c7;">ซื้อ Aether Ticket 100M อัตโนมัติ</div>
            <div class="zst-subtitle">ตั้งให้บอทซื้อ Aether Ticket 100M (ใบละ 100M Æ) เก็บไว้อัตโนมัติเมื่อเงินในตัวถึงเป้าหมาย — เลือกติ๊กเปิดเฉพาะจอที่ต้องการได้</div>
          </div>
        </div>
        <div class="at-summary-pills" id="at-summary-pills">
          <span class="at-pill is-sky" id="at-pill-enabled">เปิดใช้ 0 จอ</span>
          <span class="at-pill is-amber" id="at-pill-tickets">ตั๋วในกระเป๋ารวม 0 ใบ (= 0 M)</span>
          <span class="at-pill is-green" id="at-pill-ready">พร้อมซื้อตอนนี้ 0 จอ</span>
        </div>
      </div>

      <div class="at-global-bar" id="at-global-bar">
        <div class="at-global-fields">
          <div class="at-field-group">
            <div class="at-field-label-row">
              <label for="at-global-trigger" class="at-field-label">💰 ซื้อเมื่อเงินถึง (M)</label>
              <input type="number" id="at-global-trigger" class="at-num-input" min="100" max="2000" step="10" value="150">
            </div>
            <div class="at-chips-row">${triggerChipsHtml}</div>
          </div>
          <div class="at-field-group">
            <div class="at-field-label-row">
              <label for="at-global-keep" class="at-field-label">🪙 เหลือเงินติดตัว (M)</label>
              <input type="number" id="at-global-keep" class="at-num-input" min="0" max="1900" step="5" value="10">
            </div>
            <div class="at-chips-row">${keepChipsHtml}</div>
          </div>
        </div>

        <div class="at-preview-line" id="at-global-preview">💡 เมื่อเงินถึง 150M จะซื้อ 1 ใบ (100M) เหลือติดตัว ~50M</div>

        <div class="at-actions-row">
          <label class="at-autotrip-label" for="at-global-autotrip">
            <input type="checkbox" id="at-global-autotrip" checked>
            <span>กลับเมืองไปซื้อทันทีเมื่อเงินถึง</span>
            <span class="at-autotrip-hint">(ถ้าไม่ติ๊ก จะซื้อเฉพาะตอนบอทแวะร้านค้าในเมืองอยู่แล้ว)</span>
          </label>
          <div class="at-btn-bar">
            <button type="button" class="btn btn-sm at-btn-gold" id="at-btn-save-global">💾 บันทึกค่ากลาง</button>
            <button type="button" class="btn btn-secondary btn-sm" id="at-btn-enable-all">✅ ติ๊กเปิดทุกจอ</button>
            <button type="button" class="btn btn-secondary btn-sm" id="at-btn-disable-all">⬜ ปิดทุกจอ</button>
            <button type="button" class="btn btn-ghost btn-sm" id="at-btn-refresh">🔄 รีเฟรช</button>
          </div>
        </div>
      </div>

      <div class="at-filter-bar">
        <input type="text" id="at-search" class="at-search-input" placeholder="🔍 ค้นหาชื่อจอ หรือชื่อตัวละคร..." autocomplete="off">
        <label class="at-autotrip-label" for="at-online-only" style="font-size: 11.5px; color: #cbd5e1;">
          <input type="checkbox" id="at-online-only" ${loadOnlineOnly() ? 'checked' : ''}>
          <span>เฉพาะจอออนไลน์</span>
        </label>
      </div>

      <div class="at-clients-list" id="at-clients-list">
        <div class="at-empty">กำลังโหลดข้อมูล Aether Ticket...</div>
      </div>
    `;

    bindEvents(card);
    updateGlobalPreview();
    return true;
  }

  function updateGlobalPreview() {
    const trigEl = document.getElementById('at-global-trigger');
    const keepEl = document.getElementById('at-global-keep');
    const prevEl = document.getElementById('at-global-preview');
    if (!trigEl || !keepEl || !prevEl) return;

    const m = computeMath(trigEl.value, keepEl.value);
    const keepNote = m.capped
      ? ` <span style="color:#fb923c;">(ปรับเหลือติดตัวสูงสุดอัตโนมัติเป็น ${fmtM(m.effectiveKeep)}M เพื่อไม่ให้ชนเป้าหมาย ${fmtM(m.trigger)}M)</span>`
      : '';
    prevEl.innerHTML = `💡 เมื่อเงินถึง <b>${fmtM(m.trigger)}M</b> จะซื้อ <b>${m.qty} ใบ</b> (${fmtM(m.spent)}M) เหลือติดตัว <b>~${fmtM(m.leftover)}M</b>${keepNote}`;

    document.querySelectorAll('[data-at-trigger-preset]').forEach(btn => {
      btn.classList.toggle('is-active', Number(btn.getAttribute('data-at-trigger-preset')) === Number(trigEl.value));
    });
    document.querySelectorAll('[data-at-keep-preset]').forEach(btn => {
      btn.classList.toggle('is-active', Number(btn.getAttribute('data-at-keep-preset')) === Number(keepEl.value));
    });
  }

  function isGlobalBarFocused() {
    const bar = document.getElementById('at-global-bar');
    return Boolean(bar && document.activeElement && bar.contains(document.activeElement));
  }

  function isListInputFocused() {
    const list = document.getElementById('at-clients-list');
    if (!list || !document.activeElement || !list.contains(document.activeElement)) return false;
    const tag = (document.activeElement.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }

  function syncGlobalControlsFromData() {
    if (!latestData || !latestData.settings) return;
    if (globalDirty || isGlobalBarFocused()) return;
    const s = latestData.settings;
    const trigEl = document.getElementById('at-global-trigger');
    const keepEl = document.getElementById('at-global-keep');
    const tripEl = document.getElementById('at-global-autotrip');
    if (trigEl && s.triggerMillion != null) trigEl.value = String(s.triggerMillion);
    if (keepEl && s.keepMillion != null) keepEl.value = String(s.keepMillion);
    if (tripEl && typeof s.autoTrip === 'boolean') tripEl.checked = s.autoTrip;
    updateGlobalPreview();
  }

  function syncSummaryPills() {
    const sum = (latestData && latestData.summary) || {};
    const enEl = document.getElementById('at-pill-enabled');
    const tkEl = document.getElementById('at-pill-tickets');
    const rdEl = document.getElementById('at-pill-ready');
    const totalTickets = Number(sum.totalTickets) || 0;
    const totalValM = Math.round(((Number(sum.totalTicketValueZeny) || (totalTickets * TICKET_UNIT_ZENY)) / 1000000));
    if (enEl) enEl.textContent = `เปิดใช้ ${Number(sum.enabledClients) || 0} จอ`;
    if (tkEl) tkEl.textContent = `ตั๋วในกระเป๋ารวม ${totalTickets.toLocaleString('en-US')} ใบ (= ${totalValM.toLocaleString('en-US')} M)`;
    if (rdEl) rdEl.textContent = `พร้อมซื้อตอนนี้ ${Number(sum.readyClients) || 0} จอ`;
  }

  function getStatusMeta(c) {
    if (c.isTicketBuying) return { cls: 'buying', text: 'กำลังซื้อ...' };
    if (c.enabled && c.readyToBuy) return { cls: 'ready', text: `พร้อมซื้อ ${Math.max(1, Number(c.plannedQty) || 1)} ใบ` };
    if (c.enabled && c.lastError) return { cls: 'err', text: 'มีข้อผิดพลาด', title: c.lastError };
    if (c.enabled) return { cls: 'waiting', text: `รอถึง ${fmtM(c.effectiveTriggerMillion)}M` };
    return { cls: 'off', text: 'ปิดอยู่' };
  }

  function updateRowsInPlace() {
    if (!latestData || !Array.isArray(latestData.clients)) return;
    const list = document.getElementById('at-clients-list');
    if (!list) return;
    const byId = new Map(latestData.clients.map(c => [c.profileId, c]));
    list.querySelectorAll('.at-client-row[data-at-profile]').forEach(row => {
      const pid = row.getAttribute('data-at-profile');
      const c = byId.get(pid);
      if (!c) return;
      row.classList.toggle('is-enabled', !!c.enabled);
      row.classList.toggle('is-ready', !!(c.enabled && c.readyToBuy));
      row.classList.toggle('is-offline', !c.online);

      const cb = row.querySelector('[data-at-toggle]');
      if (cb && document.activeElement !== cb) cb.checked = !!c.enabled;

      const zenyEl = row.querySelector('.at-row-zeny');
      if (zenyEl) zenyEl.textContent = fmtZeny(c.zeny);

      const tkEl = row.querySelector('.at-row-tickets');
      const tc = Math.max(0, Number(c.ticketCount) || 0);
      if (tkEl) tkEl.textContent = `🎫 ${tc.toLocaleString('en-US')} ใบ (${(tc * TICKET_UNIT_M).toLocaleString('en-US')}M)`;

      const st = getStatusMeta(c);
      const stEl = row.querySelector('.at-row-status');
      if (stEl) {
        stEl.className = 'at-row-status ' + st.cls;
        stEl.textContent = st.text;
        stEl.title = st.title || '';
      }

      const buyBtn = row.querySelector('[data-at-buy-now]');
      if (buyBtn) {
        buyBtn.disabled = !c.online || !!c.jailed || (Number(c.zeny) || 0) < TICKET_UNIT_ZENY || !!c.isTicketBuying;
      }
    });
  }

  function renderClientsList() {
    const list = document.getElementById('at-clients-list');
    if (!list) return;
    if (!latestData) {
      list.innerHTML = `<div class="at-empty">${lastError ? '❌ โหลดข้อมูลไม่สำเร็จ: ' + esc(lastError) : 'กำลังโหลดข้อมูล Aether Ticket...'}</div>`;
      return;
    }

    if (isListInputFocused() || dirtyRowProfiles.size > 0) {
      needsFullRender = true;
      updateRowsInPlace();
      return;
    }

    needsFullRender = false;
    const searchEl = document.getElementById('at-search');
    const onlineEl = document.getElementById('at-online-only');
    const q = (searchEl ? searchEl.value : '').trim().toLowerCase();
    const onlineOnly = onlineEl ? onlineEl.checked : true;
    const globalTrig = latestData.settings ? latestData.settings.triggerMillion : 150;
    const globalKeep = latestData.settings ? latestData.settings.keepMillion : 10;

    const rows = (latestData.clients || []).filter(c => {
      if (onlineOnly && !c.online) return false;
      if (!q) return true;
      return String(c.name || '').toLowerCase().includes(q)
        || String(c.characterName || '').toLowerCase().includes(q)
        || String(c.profileId || '').toLowerCase().includes(q);
    });

    if (rows.length === 0) {
      list.innerHTML = `<div class="at-empty">${onlineOnly ? 'ไม่พบจอออนไลน์ที่ตรงกับเงื่อนไข — ลองติ๊ก "เฉพาะจอออนไลน์" ออกเพื่อดูทุกจอ' : 'ไม่พบจอเกมที่ตรงกับคำค้นหา'}</div>`;
      return;
    }

    list.innerHTML = rows.map(c => {
      const tc = Math.max(0, Number(c.ticketCount) || 0);
      const st = getStatusMeta(c);
      const dotCls = c.jailed ? 'jail' : (c.online ? 'on' : 'off');
      const dotTxt = c.jailed ? 'ติดคุก' : (c.online ? 'ออนไลน์' : 'ออฟไลน์');
      const rowCls = [
        'at-client-row',
        c.enabled ? 'is-enabled' : '',
        (c.enabled && c.readyToBuy) ? 'is-ready' : '',
        !c.online ? 'is-offline' : ''
      ].filter(Boolean).join(' ');
      const trigVal = (c.triggerMillion !== null && c.triggerMillion !== undefined) ? String(c.triggerMillion) : '';
      const keepVal = (c.keepMillion !== null && c.keepMillion !== undefined) ? String(c.keepMillion) : '';
      const buyDisabled = (!c.online || !!c.jailed || (Number(c.zeny) || 0) < TICKET_UNIT_ZENY || !!c.isTicketBuying) ? 'disabled' : '';
      const charDisplay = c.characterName ? esc(c.characterName) : '-';

      return `
        <div class="${rowCls}" data-at-profile="${esc(c.profileId)}">
          <div class="at-row-ident">
            <input type="checkbox" class="at-row-check" data-at-toggle="${esc(c.profileId)}" ${c.enabled ? 'checked' : ''} title="เปิด/ปิดซื้อ Aether Ticket 100M อัตโนมัติสำหรับจอนี้">
            <div class="at-row-names">
              <div class="at-row-name-line">
                <span class="at-row-profile" title="${esc(c.name || c.profileId)}">${esc(c.name || c.profileId)}</span>
                <span class="at-state-dot ${dotCls}">${dotTxt}</span>
              </div>
              <span class="at-row-char" title="${charDisplay}">${charDisplay}</span>
            </div>
          </div>

          <div class="at-row-wallet">
            <span class="at-row-zeny">${esc(fmtZeny(c.zeny))}</span>
            <span class="at-row-tickets">🎫 ${tc.toLocaleString('en-US')} ใบ (${(tc * TICKET_UNIT_M).toLocaleString('en-US')}M)</span>
          </div>

          <div class="at-row-overrides">
            <label class="at-ovr-field" title="เว้นว่าง = ใช้ค่ากลาง (${esc(globalTrig)}M)">
              <span>ถึง</span>
              <input type="number" class="at-ovr-input" data-at-trigger="${esc(c.profileId)}" min="100" max="2000" step="10" value="${esc(trigVal)}" placeholder="${esc(globalTrig)}">
              <span>M</span>
            </label>
            <label class="at-ovr-field" title="เว้นว่าง = ใช้ค่ากลาง (${esc(globalKeep)}M)">
              <span>เหลือ</span>
              <input type="number" class="at-ovr-input" data-at-keep="${esc(c.profileId)}" min="0" max="1900" step="5" value="${esc(keepVal)}" placeholder="${esc(globalKeep)}">
              <span>M</span>
            </label>
          </div>

          <div class="at-row-status ${st.cls}" title="${esc(st.title || '')}">${esc(st.text)}</div>

          <div>
            <button type="button" class="btn btn-sm at-btn-gold" data-at-buy-now="${esc(c.profileId)}" style="font-size: 11px; padding: 4px 9px; white-space: nowrap;" ${buyDisabled}>🎫 ซื้อทันที</button>
          </div>
        </div>
      `;
    }).join('');
  }

  async function refresh() {
    if (!renderShell() && !initialized) return;
    if (fetching) return;
    fetching = true;
    try {
      const resp = await fetch(`${getApiBase()}/api/aether-ticket`);
      const json = await resp.json();
      if (!resp.ok || !json || json.success === false) {
        lastError = (json && json.error) || ('HTTP ' + resp.status);
        renderClientsList();
        return;
      }
      lastError = null;
      latestData = json;
      syncSummaryPills();
      syncGlobalControlsFromData();
      renderClientsList();
    } catch (e) {
      lastError = e.message || 'เชื่อมต่อไม่สำเร็จ';
      if (!latestData) renderClientsList();
    } finally {
      fetching = false;
    }
  }

  async function postJson(url, body) {
    const resp = await fetch(`${getApiBase()}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    let json = null;
    try { json = await resp.json(); } catch (e) { json = null; }
    if (!resp.ok || (json && json.success === false)) {
      throw new Error((json && json.error) || ('HTTP ' + resp.status));
    }
    return json;
  }

  async function saveGlobalSettings() {
    const trigEl = document.getElementById('at-global-trigger');
    const keepEl = document.getElementById('at-global-keep');
    const tripEl = document.getElementById('at-global-autotrip');
    const m = computeMath(trigEl ? trigEl.value : 150, keepEl ? keepEl.value : 10);
    if (trigEl) trigEl.value = String(m.trigger);
    if (keepEl) keepEl.value = String(m.rawKeep);
    updateGlobalPreview();

    try {
      await postJson('/api/aether-ticket/settings', {
        triggerMillion: m.trigger,
        keepMillion: m.rawKeep,
        autoTrip: tripEl ? !!tripEl.checked : true
      });
      globalDirty = false;
      toast(`💾 บันทึกค่ากลาง Aether Ticket 100M (ถึง ${m.trigger}M / เหลือ ${m.rawKeep}M) เรียบร้อย`, 'success');
      await refresh();
    } catch (e) {
      toast(`❌ บันทึกค่ากลางไม่สำเร็จ: ${e.message}`, 'error');
    }
  }

  async function toggleAllProfiles(enabled) {
    try {
      await postJson('/api/aether-ticket/toggle', { profileId: '*', enabled: !!enabled });
      toast(enabled ? '✅ เปิดซื้อ Aether Ticket 100M ทุกจอแล้ว' : '⬜ ปิดซื้อ Aether Ticket 100M ทุกจอแล้ว', 'success');
      await refresh();
    } catch (e) {
      toast(`❌ อัปเดตทุกจอไม่สำเร็จ: ${e.message}`, 'error');
    }
  }

  async function applyProfileOverride(profileId, row) {
    const trigInp = row.querySelector('[data-at-trigger]');
    const keepInp = row.querySelector('[data-at-keep]');
    const rawTrig = trigInp ? trigInp.value.trim() : '';
    const rawKeep = keepInp ? keepInp.value.trim() : '';

    const payload = { profileId };
    if (rawTrig === '') {
      payload.triggerMillion = null;
    } else {
      const t = Math.max(100, Math.min(2000, Math.round(Number(rawTrig) || 100)));
      if (trigInp) trigInp.value = String(t);
      payload.triggerMillion = t;
    }
    if (rawKeep === '') {
      payload.keepMillion = null;
    } else {
      const k = Math.max(0, Math.min(1900, Math.round(Number(rawKeep) || 0)));
      if (keepInp) keepInp.value = String(k);
      payload.keepMillion = k;
    }

    try {
      await postJson('/api/aether-ticket/toggle', payload);
      dirtyRowProfiles.delete(profileId);
      toast(`✅ อัปเดตค่าเฉพาะจอเรียบร้อย`, 'success');
      await refresh();
    } catch (e) {
      toast(`❌ อัปเดตค่าเฉพาะจอไม่สำเร็จ: ${e.message}`, 'error');
    }
  }

  function bindEvents(card) {
    const trigEl = card.querySelector('#at-global-trigger');
    const keepEl = card.querySelector('#at-global-keep');
    const tripEl = card.querySelector('#at-global-autotrip');

    [trigEl, keepEl].forEach(el => {
      if (!el) return;
      el.addEventListener('input', () => {
        globalDirty = true;
        updateGlobalPreview();
      });
    });
    if (tripEl) {
      tripEl.addEventListener('change', () => {
        globalDirty = true;
      });
    }

    card.querySelectorAll('[data-at-trigger-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!trigEl) return;
        trigEl.value = btn.getAttribute('data-at-trigger-preset');
        globalDirty = true;
        updateGlobalPreview();
      });
    });
    card.querySelectorAll('[data-at-keep-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!keepEl) return;
        keepEl.value = btn.getAttribute('data-at-keep-preset');
        globalDirty = true;
        updateGlobalPreview();
      });
    });

    card.querySelector('#at-btn-save-global')?.addEventListener('click', saveGlobalSettings);
    card.querySelector('#at-btn-enable-all')?.addEventListener('click', () => toggleAllProfiles(true));
    card.querySelector('#at-btn-disable-all')?.addEventListener('click', () => toggleAllProfiles(false));
    card.querySelector('#at-btn-refresh')?.addEventListener('click', () => {
      globalDirty = false;
      dirtyRowProfiles.clear();
      refresh();
    });

    const searchEl = card.querySelector('#at-search');
    if (searchEl) {
      searchEl.addEventListener('input', () => renderClientsList());
    }
    const onlineEl = card.querySelector('#at-online-only');
    if (onlineEl) {
      onlineEl.addEventListener('change', () => {
        saveOnlineOnly(onlineEl.checked);
        renderClientsList();
      });
    }

    const listEl = card.querySelector('#at-clients-list');
    if (listEl) {
      listEl.addEventListener('change', async (ev) => {
        const toggleEl = ev.target.closest('[data-at-toggle]');
        if (toggleEl) {
          const pid = toggleEl.getAttribute('data-at-toggle');
          const enabled = !!toggleEl.checked;
          try {
            await postJson('/api/aether-ticket/toggle', { profileId: pid, enabled });
            toast(enabled ? '✅ เปิดซื้อ Aether Ticket 100M สำหรับจอนี้แล้ว' : '⬜ ปิดซื้อ Aether Ticket 100M สำหรับจอนี้แล้ว', 'success');
            await refresh();
          } catch (e) {
            toggleEl.checked = !enabled;
            toast(`❌ เปลี่ยนสถานะไม่สำเร็จ: ${e.message}`, 'error');
          }
          return;
        }
        const ovrEl = ev.target.closest('[data-at-trigger], [data-at-keep]');
        if (ovrEl) {
          const row = ovrEl.closest('.at-client-row[data-at-profile]');
          if (row) {
            await applyProfileOverride(row.getAttribute('data-at-profile'), row);
          }
        }
      });

      listEl.addEventListener('input', (ev) => {
        const ovrEl = ev.target.closest('[data-at-trigger], [data-at-keep]');
        if (ovrEl) {
          const row = ovrEl.closest('.at-client-row[data-at-profile]');
          if (row) dirtyRowProfiles.add(row.getAttribute('data-at-profile'));
        }
      });

      listEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          const ovrEl = ev.target.closest('[data-at-trigger], [data-at-keep]');
          if (ovrEl) {
            ev.preventDefault();
            ovrEl.blur();
          }
        }
      });

      listEl.addEventListener('focusout', () => {
        setTimeout(() => {
          if (needsFullRender && !isListInputFocused() && dirtyRowProfiles.size === 0) {
            renderClientsList();
          }
        }, 120);
      });

      listEl.addEventListener('click', async (ev) => {
        const buyBtn = ev.target.closest('[data-at-buy-now]');
        if (!buyBtn || buyBtn.disabled) return;
        const pid = buyBtn.getAttribute('data-at-buy-now');
        const origTxt = buyBtn.textContent;
        buyBtn.disabled = true;
        buyBtn.textContent = '⏳ กำลังสั่ง...';
        try {
          await postJson('/api/aether-ticket/buy-now', { profileId: pid });
          toast('🎫 ส่งคำสั่งซื้อ Aether Ticket 100M ทันทีแล้ว', 'success');
          await refresh();
        } catch (e) {
          buyBtn.disabled = false;
          toast(`❌ สั่งซื้อไม่สำเร็จ: ${e.message}`, 'error');
        } finally {
          buyBtn.textContent = origTxt;
        }
      });
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (!document.hidden && isZenyTabVisible()) {
        refresh();
      }
    }, POLL_INTERVAL_MS);
  }

  function onTabShown() {
    renderShell();
    refresh();
    startPolling();
  }

  function init() {
    renderShell();
    startPolling();
    if (isZenyTabVisible()) {
      refresh();
    }
    window.addEventListener('pm-main-tab-changed', (ev) => {
      if (ev && ev.detail && ev.detail.tabName === 'zeny') {
        onTabShown();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && isZenyTabVisible()) {
        refresh();
      }
    });
  }

  window.AetherTicketUI = {
    refresh,
    onTabShown
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
