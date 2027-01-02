'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const MANAGER_DIR = path.resolve(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(MANAGER_DIR, 'server.js'), 'utf8');
const fleetSrc = fs.readFileSync(path.join(MANAGER_DIR, 'fleet_zeny_consolidation.js'), 'utf8');
const towerSrc = fs.readFileSync(path.join(MANAGER_DIR, 'tower_carry.js'), 'utf8');
const discordSrc = fs.readFileSync(path.join(MANAGER_DIR, 'discord_bot.js'), 'utf8');
const mainLoaderSrc = fs.readFileSync(path.join(MANAGER_DIR, 'game_loader', 'main.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'app.js'), 'utf8');
const indexHtmlSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'index.html'), 'utf8');
const updateLogSrc = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'update_log.js'), 'utf8');

const { createFleetZenyConsolidationService } = require('../fleet_zeny_consolidation');
const { createTowerCarryService } = require('../tower_carry');

// Helper: extract LIVE_STATE_EVAL char-select block from manager/server.js
function extractServerCharSelectScript() {
  const charPanelMarker = "const charPanel = document.querySelector('.panel.char-select, .char-select, .nx-roster, .login.nx-roster');";
  const charPanelIdx = serverSrc.indexOf(charPanelMarker);
  assert.ok(charPanelIdx > 0, 'LIVE_STATE_EVAL charPanel marker not found');
  const startIdx = serverSrc.lastIndexOf("const hasHud = Boolean(document.querySelector('.hud, .hud-status, .hud-name'));", charPanelIdx);
  assert.ok(startIdx > 0, 'LIVE_STATE_EVAL char-select start marker not found');
  const endMarker = "if (errText) {";
  const endIdx = serverSrc.indexOf(endMarker, charPanelIdx);
  assert.ok(endIdx > startIdx, 'LIVE_STATE_EVAL char-select end marker not found');
  // Unescape template-literal backslashes from LIVE_STATE_EVAL (`...`)
  const rawSnippet = serverSrc.slice(startIdx, endIdx);
  const unescaped = vm.runInNewContext('`' + rawSnippet.replace(/`/g, '\\`') + '`');
  return `(function(document, window, sessionStorage, localStorage, s) {\n${unescaped}\n}\nreturn { screenPhase: charPanel ? 'char_select' : screenPhase, charPanelFound: Boolean(charPanel), s };\n})`;
}

// Minimal mock DOM helper for querySelector / querySelectorAll
function makeEl({ classes = [], tag = 'div', innerText = '', textContent = null, attrs = {}, children = [], width = 100, height = 40 } = {}) {
  const classSet = new Set(classes);
  const el = {
    tagName: tag.toUpperCase(),
    offsetWidth: width,
    offsetHeight: height,
    innerText,
    textContent: textContent !== null ? textContent : innerText,
    children,
    parentElement: null,
    clicked: 0,
    click() { this.clicked += 1; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    classList: { contains: (c) => classSet.has(c) }
  };
  for (const ch of children) ch.parentElement = el;

  function matchesSimple(node, sel) {
    sel = sel.trim();
    if (!sel) return false;
    // Handle :not(...)
    const notMatches = [];
    let base = sel.replace(/:not\(([^)]+)\)/g, (_, inner) => {
      notMatches.push(inner.trim());
      return '';
    });
    for (const nm of notMatches) {
      if (matchesSimple(node, nm)) return false;
    }
    const tagMatch = base.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch && node.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    const clsMatches = base.match(/\.([a-zA-Z0-9_-]+)/g) || [];
    for (const cm of clsMatches) {
      if (!node.classList.contains(cm.slice(1))) return false;
    }
    return true;
  }

  function collectAll(root, out = []) {
    for (const ch of root.children || []) {
      out.push(ch);
      collectAll(ch, out);
    }
    return out;
  }

  function matchesChain(node, chain) {
    const parts = chain.trim().split(/\s+/);
    if (!matchesSimple(node, parts[parts.length - 1])) return false;
    let cur = node.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  el.closest = function(selector) {
    const groups = selector.split(',').map(s => s.trim()).filter(Boolean);
    let cur = el;
    while (cur) {
      if (groups.some(g => matchesSimple(cur, g))) return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  el.querySelectorAll = function(selector) {
    const groups = selector.split(',').map(s => s.trim()).filter(Boolean);
    const all = collectAll(el);
    const seen = new Set();
    const res = [];
    for (const n of all) {
      if (!seen.has(n) && groups.some(g => matchesChain(n, g))) {
        seen.add(n);
        res.push(n);
      }
    }
    return res;
  };

  el.querySelector = function(selector) {
    return el.querySelectorAll(selector)[0] || null;
  };

  return el;
}

// ============================================================================
// 1. UI 2.0 Character Select parser & jail detection (manager/server.js)
// ============================================================================
test('server.js LIVE_STATE_EVAL detects UI 2.0 .nx-roster CharacterSelect and parses preview panel + jail', () => {
  const fn = vm.runInNewContext(extractServerCharSelectScript());
  const storage = { getItem: () => null };

  // UI 2.0 DOM: outer .login.nx-roster without .char-select class; .char-card.selected has only <b>; preview in .nx-now
  const card = makeEl({
    tag: 'button',
    classes: ['char-card', 'selected'],
    children: [makeEl({ tag: 'b', innerText: 'AetherArcher' })]
  });
  const preview = makeEl({
    tag: 'div',
    classes: ['nx-now'],
    children: [
      makeEl({ tag: 'b', innerText: 'AetherArcher' }),
      makeEl({
        tag: 'p',
        innerText: 'Sniper Lv.125 / Job 50 คุก (Prison)',
        children: [
          makeEl({ tag: 'strong', innerText: 'Sniper' }),
          makeEl({ tag: 'span', innerText: 'Lv.125 / Job 50' }),
          makeEl({ tag: 'span', innerText: 'คุก (Prison)' })
        ]
      })
    ]
  });
  const doc = makeEl({
    tag: 'body',
    children: [makeEl({ tag: 'div', classes: ['login', 'nx-roster'], children: [card, preview] })]
  });

  const s = { charName: null, charClass: null, baseLv: null, map: null };
  const res = fn(doc, {}, storage, storage, s);
  assert.equal(res.charPanelFound, true);
  assert.equal(res.screenPhase, 'char_select');
  assert.equal(s.charName, 'AetherArcher');
  assert.equal(s.charClass, 'Sniper');
  assert.equal(s.baseLv, 125);
  assert.equal(s.charSelectInJail, true);
  assert.equal(s.map, 'คุก');
});

test('server.js LIVE_STATE_EVAL UI 2.0 CharSelect does NOT treat คุกใต้ดินรูน as jail and supports Classic layout', () => {
  const fn = vm.runInNewContext(extractServerCharSelectScript());
  const storage = { getItem: () => null };

  // UI 2.0 with คุกใต้ดินรูน in .nx-now
  const card20 = makeEl({
    tag: 'button',
    classes: ['char-card', 'selected'],
    children: [makeEl({ tag: 'b', innerText: 'RuneFarmer' })]
  });
  const preview20 = makeEl({
    tag: 'div',
    classes: ['nx-now'],
    children: [
      makeEl({ tag: 'b', innerText: 'RuneFarmer' }),
      makeEl({
        tag: 'p',
        innerText: 'High Wizard Lv.140 / Job 55 คุกใต้ดินรูน',
        children: [
          makeEl({ tag: 'strong', innerText: 'High Wizard' }),
          makeEl({ tag: 'span', innerText: 'Lv.140 / Job 55' }),
          makeEl({ tag: 'span', innerText: 'คุกใต้ดินรูน' })
        ]
      })
    ]
  });
  const doc20 = makeEl({
    tag: 'body',
    children: [makeEl({ tag: 'div', classes: ['login', 'nx-roster'], children: [card20, preview20] })]
  });
  const s20 = { charName: null, charClass: null, baseLv: null, map: null };
  fn(doc20, {}, storage, storage, s20);
  assert.equal(s20.charName, 'RuneFarmer');
  assert.equal(s20.charClass, 'High Wizard');
  assert.equal(s20.baseLv, 140);
  assert.equal(Boolean(s20.charSelectInJail), false);

  // Classic layout (.panel.char-select with .char-name / .char-sub / .char-map)
  const cardClassic = makeEl({
    tag: 'button',
    classes: ['char-card', 'selected'],
    children: [
      makeEl({ tag: 'div', classes: ['char-name'], innerText: 'ClassicKnight' }),
      makeEl({ tag: 'div', classes: ['char-sub'], innerText: 'Lord Knight · Lv.99' }),
      makeEl({ tag: 'div', classes: ['char-map'], innerText: 'คุก' })
    ]
  });
  const docClassic = makeEl({
    tag: 'body',
    children: [makeEl({ tag: 'div', classes: ['panel', 'char-select'], children: [cardClassic] })]
  });
  const sClassic = { charName: null, charClass: null, baseLv: null, map: null };
  fn(docClassic, {}, storage, storage, sClassic);
  assert.equal(sClassic.charName, 'ClassicKnight');
  assert.equal(sClassic.charClass, 'Lord Knight');
  assert.equal(sClassic.baseLv, 99);
  assert.equal(sClassic.charSelectInJail, true);
});

// ============================================================================
// 2. .storage-window:not(.binder-window) Card Binder collision (server.js)
// ============================================================================
test('server.js closeStorageAndDialogs excludes .binder-window when closing storage', () => {
  assert.match(serverSrc, /\.storage-window:not\(\.binder-window\)\s+\.win-close/);
  assert.doesNotMatch(serverSrc, /['"]\.storage-window\s+\.win-close/);

  const binderClose = makeEl({ tag: 'button', classes: ['win-close'] });
  const storageClose = makeEl({ tag: 'button', classes: ['win-close'] });
  const doc = makeEl({
    tag: 'body',
    children: [
      makeEl({ tag: 'div', classes: ['storage-window', 'binder-window', 'panel'], children: [binderClose] }),
      makeEl({ tag: 'div', classes: ['storage-window', 'panel'], children: [storageClose] })
    ]
  });
  doc.querySelectorAll('.storage-window:not(.binder-window) .win-close, .npc-dialog .win-close').forEach(b => b.click());
  assert.equal(storageClose.clicked, 1);
  assert.equal(binderClose.clicked, 0);
});

// ============================================================================
// 3. Consolidation Shop NPC selection prefers npcId 101 / name over n2 (server.js)
// ============================================================================
test('server.js runConsolidationQuickSellTrash prefers npcId 101 / shop name before n2 fallback', () => {
  const startIdx = serverSrc.indexOf('window.runConsolidationQuickSellTrash = async function');
  assert.ok(startIdx > 0);
  const block = serverSrc.slice(startIdx, startIdx + 3000);
  assert.match(block, /Number\(n\.npcId\)\s*===\s*101/);
  assert.match(block, /Shopkeeper\|Bor\|Lumi\|Sahra\|ร้านค้า/);

  // Extract shopNpc selection loop and execute it against a map where n2 comes BEFORE Shopkeeper Bor
  const loopStart = block.indexOf('let shopNpc = null;');
  const loopEnd = block.indexOf('if (shopNpc && Number.isFinite(shopNpc.x)', loopStart);
  assert.ok(loopStart >= 0 && loopEnd > loopStart);
  const selectorSnippet = `(function(room) {\n${block.slice(loopStart, loopEnd)}\nreturn shopNpc;\n})`;
  const pickShop = vm.runInNewContext(selectorSnippet);

  const npcs1 = new Map([
    ['n2', { npcId: 100, name: 'Healer Mira', x: 1490, y: 4298 }],
    ['n9', { npcId: 101, name: 'Shopkeeper Bor', x: 3225, y: 5190 }]
  ]);
  assert.deepEqual({ ...pickShop({ state: { npcs: npcs1 } }) }, { key: 'n9', x: 3225, y: 5190 });

  const npcsSahra = new Map([
    ['n2', { npcId: 201, name: 'Alice Service', x: 2710, y: 1960 }],
    ['n7', { npcId: 238, name: 'Caravan Merchant Sahra', x: 3059, y: 1958 }]
  ]);
  assert.deepEqual({ ...pickShop({ state: { npcs: npcsSahra } }) }, { key: 'n7', x: 3059, y: 1958 });

  const npcsFallbackOnly = new Map([
    ['n2', { npcId: 999, name: 'Unknown Vendor', x: 100, y: 200 }]
  ]);
  assert.deepEqual({ ...pickShop({ state: { npcs: npcsFallbackOnly } }) }, { key: 'n2', x: 100, y: 200 });
});

// ============================================================================
// 4. Capital 2.5D coordinates (3864, 4749) & Tower Keeper dynamic lookup
// ============================================================================
test('Capital 2.5D trade/gather coordinates updated from old 2D coords across server, fleet, and tower_carry', () => {
  assert.doesNotMatch(serverSrc, /1664,\s*y:\s*1968/);
  assert.doesNotMatch(fleetSrc, /1664,\s*y:\s*1968/);
  assert.doesNotMatch(towerSrc, /\b1480\b/);
  assert.doesNotMatch(towerSrc, /\b1478\b/);
  assert.doesNotMatch(towerSrc, /\b1734\b/);

  const server3864 = (serverSrc.match(/x:\s*3864,\s*y:\s*4749/g) || []).length;
  const fleet3864 = (fleetSrc.match(/x:\s*3864,\s*y:\s*4749/g) || []).length;
  assert.ok(server3864 >= 4, `expected >= 4 capital_crystal fallbacks in server.js, got ${server3864}`);
  assert.ok(fleet3864 >= 7, `expected >= 7 capital_crystal fallbacks in fleet_zeny_consolidation.js, got ${fleet3864}`);
  assert.match(towerSrc, /CAPITAL_GATHER_FALLBACK\s*=\s*\{\s*x:\s*3864,\s*y:\s*4749\s*\}/);
  assert.match(towerSrc, /TOWER_KEEPER_FALLBACK\s*=\s*\{\s*x:\s*2995,\s*y:\s*3381\s*\}/);
});

test('tower_carry recallToCapital dynamically locates Tower Keeper or uses capital_crystal (3864, 4749)', async () => {
  // Verify service RECALL_AND_GATHER calls recallToCapital(null, null, null) and uses CAPITAL_GATHER_FALLBACK
  assert.match(towerSrc, /gatherCoords:\s*\{\s*x:\s*CAPITAL_GATHER_FALLBACK\.x,\s*y:\s*CAPITAL_GATHER_FALLBACK\.y,\s*channel:\s*null\s*\}/);
  assert.match(towerSrc, /recallToCapital\(null,\s*null,\s*null\)/);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-compat-'));
  const svc = createTowerCarryService({
    dataFile: path.join(tmpDir, 'tower_carry.json'),
    loadProfiles: () => [],
    evalProfilePort: async () => ({ success: true, result: {} }),
    log: () => {}
  });
  assert.equal(svc.view().state.phase, 'IDLE');

  // Extract ENSURE_TOWER_CONTROL_JS and run in VM
  const m = towerSrc.match(/const ENSURE_TOWER_CONTROL_JS = `([\s\S]*?)`;\r?\n\r?\nfunction sanitizeSettings/);
  assert.ok(m, 'ENSURE_TOWER_CONTROL_JS not found');
  const controlScript = vm.runInNewContext('`' + m[1].replace(/`/g, '\\`') + '`');

  const sentPackets = [];
  const makeRoom = ({ displayName, mapId, mePos, npcs }) => ({
    sessionId: 'me1',
    state: {
      displayName,
      mapId,
      channel: 3,
      players: new Map([['me1', { x: mePos.x, y: mePos.y, dead: false }]]),
      npcs: new Map(npcs)
    },
    onMessage: () => {},
    send: (op, payload) => { sentPackets.push({ op, payload }); }
  });

  let activeRoom = makeRoom({
    displayName: 'เมืองหลวงโซลเฮเวน',
    mapId: 'capital_crystal',
    mePos: { x: 2000, y: 2000 },
    npcs: [['n1', { npcId: 101, name: 'Shopkeeper Bor', x: 3225, y: 5190 }]]
  });

  const sandbox = {
    window: {
      getGameRoom: () => activeRoom,
      isInEndlessTowerMap: () => activeRoom.state.mapId === 'endless_tower',
      __latestCharacterData: { auto: { config: {} } }
    },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    setInterval: () => 123,
    clearInterval: () => {},
    setTimeout: () => 0,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Promise
  };
  vm.runInNewContext(controlScript, sandbox);
  const ctrl = sandbox.window.__towerCarryControl;
  assert.ok(ctrl && ctrl.__ver >= 3);

  // Case 1: In capital_crystal without Tower Keeper NPC -> walks to (3864, 4749)
  sentPackets.length = 0;
  const r1 = await ctrl.recallToCapital(null, null, null);
  assert.equal(r1.action, 'walking-to-gather');
  assert.equal(r1.x, 3864);
  assert.equal(r1.y, 4749);
  const move1 = sentPackets.find(p => p.op === 'move_to');
  assert.deepEqual({ ...move1.payload }, { x: 3864, y: 4749, auto: false });

  // Case 2: In capital with a live Tower Keeper NPC -> walks to Tower Keeper's live position
  activeRoom = makeRoom({
    displayName: 'เมืองหลวงโซลเฮเวน',
    mapId: 'capital_crystal',
    mePos: { x: 3500, y: 4000 },
    npcs: [['tk1', { npcId: 222, name: 'Tower Keeper', x: 4120, y: 4610 }]]
  });
  sentPackets.length = 0;
  const r2 = await ctrl.recallToCapital(null, null, null);
  assert.equal(r2.action, 'walking-to-gather');
  const move2 = sentPackets.find(p => p.op === 'move_to');
  assert.deepEqual({ ...move2.payload }, { x: 4120, y: 4610, auto: false });

  // Case 3: Inside endless_tower_3d -> locates live Tower Keeper (npcId 222) at (2995, 3381)
  activeRoom = makeRoom({
    displayName: 'หอคอยนิรันดร์ ชั้น 10',
    mapId: 'endless_tower',
    mePos: { x: 2500, y: 3100 },
    npcs: [['tk_live', { npcId: 222, name: 'Tower Keeper', x: 2995, y: 3381 }]]
  });
  sentPackets.length = 0;
  const r3 = await ctrl.recallToCapital(null, null, null);
  assert.equal(r3.action, 'returning-to-capital');
  const move3 = sentPackets.find(p => p.op === 'move_to');
  assert.deepEqual({ ...move3.payload }, { x: 2995 - 32, y: 3381 + 16, auto: false });

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// 5. Consolidation abort/error cleanup & bot resume (server.js & fleet_zeny_consolidation.js)
// ============================================================================
test('server.js consolidation catch awaits flag cleanup and resumes bots that were running', () => {
  const catchIdx = serverSrc.indexOf("logTask(`⛔ การรวมเงินหยุดทำงาน: ${err.message}`, 'error');");
  assert.ok(catchIdx > 0);
  const catchBlock = serverSrc.slice(catchIdx, catchIdx + 2200);
  assert.match(catchBlock, /await Promise\.all\(involvedProfiles\.map\(async/);
  assert.match(catchBlock, /window\.__isConsolidating\s*=\s*false/);
  assert.match(catchBlock, /window\.__consolidationPending\s*=\s*false/);
  assert.match(catchBlock, /window\.__consolidationReceiverMode\s*=\s*false/);
  assert.match(catchBlock, /window\.__senderTradeBusy\s*=\s*false/);
  assert.match(catchBlock, /restoreKeptFarmMap/);
  assert.match(catchBlock, /startMasterBot/);
  assert.match(catchBlock, /wasBotRunningById\.get\(p\.id\)/);
});

test('fleet_zeny_consolidation.js resumes running sender/master on prepare failure and clears flags when idle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-compat-'));
  const evalLog = [];
  const activeProfiles = new Map();
  const activeTasks = new Map();
  const activeChannels = new Map();

  const profiles = [
    { id: 'p_running', name: 'SenderRunning', debugPort: 50001 },
    { id: 'p_stopped', name: 'MasterStopped', debugPort: 50002 }
  ];

  const svc = createFleetZenyConsolidationService({
    dataDir: tmpDir,
    loadProfiles: () => profiles,
    queryClientState: async (port) => ({
      charName: port === 50001 ? 'SenderRunning' : 'MasterStopped',
      isBotRunning: port === 50001,
      autoLoop: port === 50001,
      zeny: 5000000
    }),
    evalProfilePort: async (port, code) => {
      evalLog.push({ port, code });
      if (code.includes('window.__consolidationPending = true') && code.includes('hard')) {
        return { success: true, result: { hard: [], soft: [], reconnecting: false } };
      }
      if (code.includes('window.ensureInCapital')) {
        return { success: true, result: { success: false, error: 'simulated-capital-timeout' } };
      }
      return { success: true, result: null };
    },
    ensureClientConsolidationItemHelpers: async () => {},
    activeConsolidationProfiles: activeProfiles,
    activeConsolidationTasks: activeTasks,
    activeConsolidationChannels: activeChannels,
    syncConsolidationGlobalState: () => {},
    getConsolidationState: () => ({ running: false }),
    sleep: async () => {},
    pollIntervalMs: 5,
    stage1PollIntervalMs: 5
  });

  // Helper to invoke fleet-actor HTTP route directly
  async function postActor(pathname, body) {
    let status = 200;
    let payload = null;
    const { Readable } = require('node:stream');
    const req = new Readable({
      read() {
        this.push(Buffer.from(JSON.stringify(body), 'utf8'));
        this.push(null);
      }
    });
    req.method = 'POST';
    await svc.handleRoute(req, {}, pathname, new URL('http://127.0.0.1' + pathname), (data, code = 200) => {
      status = code;
      payload = data;
    });
    return { status, payload };
  }

  async function getJobStatus(jobId) {
    let payload = null;
    const urlStr = `/api/consolidation/fleet-actor/job-status?jobId=${encodeURIComponent(jobId)}`;
    const req = { method: 'GET', url: urlStr };
    await svc.handleRoute(req, {}, '/api/consolidation/fleet-actor/job-status', new URL('http://127.0.0.1' + urlStr), (data) => {
      payload = data;
    });
    return payload;
  }

  // 1) prepare_sender fails on a RUNNING bot -> must clear flags AND call startMasterBot()
  evalLog.length = 0;
  const start1 = await postActor('/api/consolidation/fleet-actor/start-job', {
    action: 'prepare_sender',
    payload: { profileId: 'p_running', targetChannel: 2 }
  });
  assert.equal(start1.payload.success, true);
  let job1 = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 10));
    job1 = (await getJobStatus(start1.payload.jobId)).job;
    if (job1.status !== 'running') break;
  }
  assert.equal(job1.status, 'error');
  assert.equal(activeProfiles.has('p_running'), false);
  const lastEval1 = evalLog.filter(e => e.port === 50001).pop();
  assert.ok(lastEval1, 'expected cleanup eval on p_running');
  assert.match(lastEval1.code, /window\.__isConsolidating = false/);
  assert.match(lastEval1.code, /window\.__consolidationPending = false/);
  assert.match(lastEval1.code, /window\.startMasterBot/);

  // 2) prepare_master_receiver fails on a STOPPED bot -> must clear flags WITHOUT calling startMasterBot()
  evalLog.length = 0;
  const start2 = await postActor('/api/consolidation/fleet-actor/start-job', {
    action: 'prepare_master_receiver',
    payload: { profileId: 'p_stopped' }
  });
  assert.equal(start2.payload.success, true);
  let job2 = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 10));
    job2 = (await getJobStatus(start2.payload.jobId)).job;
    if (job2.status !== 'running') break;
  }
  assert.equal(job2.status, 'error');
  assert.equal(activeProfiles.has('p_stopped'), false);
  const lastEval2 = evalLog.filter(e => e.port === 50002).pop();
  assert.ok(lastEval2, 'expected cleanup eval on p_stopped');
  assert.match(lastEval2.code, /window\.__isConsolidating = false/);
  assert.match(lastEval2.code, /window\.__consolidationPending = false/);
  assert.doesNotMatch(lastEval2.code, /window\.startMasterBot/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// 6. Jail regex excludes คุกใต้ดินรูน in server.js, discord_bot.js, app.js
// ============================================================================
test('server.js, discord_bot.js, and app.js jail checks all exclude คุกใต้ดิน (คุกใต้ดินรูน)', () => {
  const filesToAudit = [
    { name: 'manager/server.js', src: serverSrc },
    { name: 'manager/discord_bot.js', src: discordSrc },
    { name: 'manager/public/app.js', src: appSrc }
  ];

  for (const { name, src } of filesToAudit) {
    const lines = src.split(/\r?\n/);
    const jailRegexLines = [];
    lines.forEach((line, idx) => {
      if (/\/[^/\n]*คุก\|[^/\n]*\/i\.test\(/.test(line)) {
        jailRegexLines.push({ lineNo: idx + 1, line });
      }
    });
    assert.ok(jailRegexLines.length > 0, `expected jail regex lines in ${name}`);
    for (const { lineNo, line } of jailRegexLines) {
      // Either the same line or the immediately preceding 3 lines (helper function guard) must exclude คุกใต้ดิน
      const contextWindow = lines.slice(Math.max(0, lineNo - 4), lineNo).join('\n');
      assert.match(
        contextWindow,
        /คุกใต้ดิน\/i\.test\(/,
        `${name}:${lineNo} jail regex is missing คุกใต้ดิน exclusion: ${line.trim()}`
      );
    }
  }

  // Functional regex check
  const isJail = (m) => !/คุกใต้ดิน/i.test(String(m || '')) && /คุก|เรือนจำ|\bprison\b|\bjail\b/i.test(String(m || ''));
  assert.equal(isJail('คุกใต้ดินรูน'), false);
  assert.equal(isJail('คุกใต้ดินรูน ชั้น 2'), false);
  assert.equal(isJail('คุก'), true);
  assert.equal(isJail('คุก (Prison)'), true);
  assert.equal(isJail('เรือนจำ'), true);
  assert.equal(isJail('Jail'), true);
});

// ============================================================================
// 7. game_loader/main.js UI 2.0 HP/SP fallback reader
// ============================================================================
test('game_loader/main.js /api/state fallback reads UI 2.0 .nx-vitals and hidden classic .bar textContent', () => {
  const startMarker = "win.webContents.executeJavaScript(`(typeof window.__getClientLiveState === 'function'";
  const startIdx = mainLoaderSrc.indexOf(startMarker);
  assert.ok(startIdx > 0, 'main.js /api/state executeJavaScript block not found');
  const exprStart = mainLoaderSrc.indexOf('`', startIdx) + 1;
  const exprEnd = mainLoaderSrc.indexOf('`)', exprStart);
  assert.ok(exprEnd > exprStart);
  const rawScript = mainLoaderSrc.slice(exprStart, exprEnd);
  const jsCode = vm.runInNewContext('`' + rawScript.replace(/`/g, '\\`') + '`');

  // Case A: UI 2.0 DOM where classic .bar-num has display:none (innerText === '') and .nx-vitals is visible
  const hpNx = makeEl({
    tag: 'div',
    classes: ['nx-bar', 'hp'],
    attrs: { 'aria-valuenow': '9876', 'aria-valuemax': '12345' },
    innerText: 'HP 9,876 / 12,345'
  });
  const spNx = makeEl({
    tag: 'div',
    classes: ['nx-bar', 'sp'],
    innerText: 'SP 1,234 / 2,500',
    textContent: 'SP 1,234 / 2,500'
  });
  const hiddenClassicHp = makeEl({
    tag: 'div',
    classes: ['bar'],
    children: [
      makeEl({ tag: 'div', classes: ['bar-fill', 'bar-hp'] }),
      makeEl({ tag: 'span', classes: ['bar-num'], innerText: '', textContent: '9876 / 12345' })
    ]
  });
  const ui2Doc = makeEl({
    tag: 'body',
    children: [
      makeEl({ tag: 'div', classes: ['nx-vitals'], children: [hpNx, spNx] }),
      hiddenClassicHp,
      makeEl({ tag: 'div', classes: ['hud-name'], innerText: 'HeroUI2' }),
      makeEl({ tag: 'div', classes: ['hud-class'], innerText: 'Sniper' }),
      makeEl({ tag: 'div', classes: ['hud-levels'], innerText: 'Base 99 42%' })
    ]
  });
  ui2Doc.getElementById = () => null;

  const resA = vm.runInNewContext(jsCode, { document: ui2Doc, window: {}, Number, String, Boolean, Array, isNaN });
  assert.equal(resA.hp, 9876);
  assert.equal(resA.hpMax, 12345);
  assert.equal(resA.sp, 1234);
  assert.equal(resA.spMax, 2500);

  // Case B: No .nx-vitals, classic .bar hidden (innerText === '', textContent has value)
  const classicOnlyDoc = makeEl({
    tag: 'body',
    children: [
      makeEl({
        tag: 'div',
        classes: ['bar'],
        children: [
          makeEl({ tag: 'div', classes: ['bar-fill', 'bar-hp'] }),
          makeEl({ tag: 'span', classes: ['bar-num'], innerText: '', textContent: '4,500 / 5,000' })
        ]
      }),
      makeEl({
        tag: 'div',
        classes: ['bar'],
        children: [
          makeEl({ tag: 'div', classes: ['bar-fill', 'bar-sp'] }),
          makeEl({ tag: 'span', classes: ['bar-num'], innerText: '', textContent: '600 / 800' })
        ]
      })
    ]
  });
  classicOnlyDoc.getElementById = () => null;

  const resB = vm.runInNewContext(jsCode, { document: classicOnlyDoc, window: {}, Number, String, Boolean, Array, isNaN });
  assert.equal(resB.hp, 4500);
  assert.equal(resB.hpMax, 5000);
  assert.equal(resB.sp, 600);
  assert.equal(resB.spMax, 800);
});

// ============================================================================
// 8. index.html cache-bust & update_log.js v4.63.32+ Rule 2.1 compliance
// ============================================================================
test('index.html bumps app.js & update_log.js (>= v4.63.32) and update_log.js complies with Rule 2.1', () => {
  const cmpVer = (a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const da = pa[i] || 0;
      const db = pb[i] || 0;
      if (da !== db) return da - db;
    }
    return 0;
  };

  assert.match(indexHtmlSrc, /<script src="app\.js\?v=4\.63\.32"><\/script>/);
  const htmlLogVerMatch = indexHtmlSrc.match(/<script src="update_log\.js\?v=(\d+\.\d+\.\d+(?:\.\d+)?)"><\/script>/);
  assert.ok(htmlLogVerMatch, 'index.html must include cache-busted update_log.js');
  assert.ok(cmpVer(htmlLogVerMatch[1], '4.63.32') >= 0, 'update_log.js ?v= must be >= 4.63.32');

  // Load update_log.js and inspect top entry + v4.63.32 entry
  const exposed = {};
  const sandbox = {
    window: exposed,
    document: {
      readyState: 'loading',
      addEventListener: () => {},
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add() {} }, appendChild() {}, addEventListener() {} }),
      body: { appendChild() {} }
    },
    localStorage: { getItem: () => null, setItem: () => {} }
  };
  // Append export hook to read UPDATE_LOGS from inside the IIFE safely
  const instrumented = updateLogSrc.replace(
    'const UPDATE_LOGS = [',
    'const UPDATE_LOGS = window.__TEST_UPDATE_LOGS = ['
  );
  vm.runInNewContext(instrumented, sandbox);
  const logs = exposed.__TEST_UPDATE_LOGS;
  assert.ok(Array.isArray(logs) && logs.length > 0);

  const latest = logs[0];
  assert.equal(latest.version, `v${htmlLogVerMatch[1]}`, 'index.html update_log.js ?v= must match UPDATE_LOGS[0].version');
  assert.ok(typeof latest.date === 'string' && latest.date.length > 0);
  assert.ok(typeof latest.title === 'string' && latest.title.length > 0);
  assert.ok(Array.isArray(latest.features) && latest.features.length > 0);
  assert.ok(Array.isArray(latest.fixes) && latest.fixes.length > 0);

  const v32 = logs.find(e => e.version === 'v4.63.32');
  assert.ok(v32, 'v4.63.32 entry must exist in UPDATE_LOGS');
  assert.ok(typeof v32.date === 'string' && v32.date.length > 0);
  assert.ok(typeof v32.title === 'string' && v32.title.includes('Aetheria 2.0'));
  assert.ok(Array.isArray(v32.features) && v32.features.length >= 3);
  assert.ok(Array.isArray(v32.fixes) && v32.fixes.length >= 4);

  const combined32 = [v32.title, ...v32.features, ...v32.fixes].join('\n');
  assert.match(combined32, /Aetheria 2\.0/);
  assert.match(combined32, /2\.5D/);
  assert.match(combined32, /Valkyrie/);
  assert.match(combined32, /แฟ้มการ์ด/);
  assert.match(combined32, /คุกใต้ดินรูน/);

  // Rule 2.1: ZERO code names, file names, function names, variable names, CSS selectors, API paths, or packet names
  const forbiddenCodePatterns = [
    /\.(?:js|json|html|css)\b/i,
    /window\./,
    /__[a-zA-Z0-9_]+/,
    /\b(?:inventory_slots|move_to|auto_set|npc_talk|tower_enter|evalProfilePort|startMasterBot|recallToCapital|restoreKeptFarmMap)\b/,
    /\b(?:nx-roster|nx-vitals|nx-pin|nx-now|storage-window|binder-window|atlas-pin|capital_crystal|crystal_hall|caravan_market_3d)\b/,
    /\/api\/|\/maps\/|\/assets\//,
    /\(\)/
  ];
  for (const entry of [latest, v32]) {
    const combined = [entry.title, ...entry.features, ...entry.fixes].join('\n');
    for (const pat of forbiddenCodePatterns) {
      assert.doesNotMatch(combined, pat, `update_log.js ${entry.version} violated Rule 2.1 (matched ${pat})`);
    }
  }
});
