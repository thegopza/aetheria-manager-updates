'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MANAGER_DIR = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'app.js'), 'utf8');
const SERVER_JS = fs.readFileSync(path.join(MANAGER_DIR, 'server.js'), 'utf8');
const BROWSER_MODE_JS = fs.readFileSync(path.join(MANAGER_DIR, 'browser_mode.js'), 'utf8');
const CARD_MARKET_API_JS = fs.readFileSync(path.join(MANAGER_DIR, 'card_market_api.js'), 'utf8');
const CARD_MANAGER_JS = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'card_manager.js'), 'utf8');
const GEAR_BUILDER_JS = fs.readFileSync(path.join(MANAGER_DIR, 'public', 'gear_builder.js'), 'utf8');

const SANDCLIFF_MAPS = [
  'เหมืองหินทรายร้าง',
  'โพรงอำพัน',
  'ห้องรากลึก'
];

const W2_STAR_MAPS = [
  'ทะเลสาบกระจกรูน',
  'ป่ารูนใต้',
  'ผาลอยรูนฟ้า',
  'พฤกษารูนโลก',
  'ป่ารูนเรืองแสง',
  'หุบสุสานมังกรรูน',
  'รากรูนโลก'
];

const W2_EXTRA_MAPS = [
  'ถ้ำบัลลังก์น้ำแข็ง',
  'ยอดหอคอยสายฟ้า',
  'หัวใจรากรูน',
  'ดินแดนสำรวจ'
];

const W3_2STAR_MAPS = [
  'ทุ่งดอกไม้ชายป่า',
  'ทะเลทรายเทวรูป',
  'ทุ่งผลึก',
  'ถ้ำหมอกวิญญาณ',
  'ทุ่งลาวาดำ'
];

const W3_3STAR_MAPS = [
  'ป่าดึกดำบรรพ์',
  'ค่ายออคป่าสน',
  'หุบลาวาลึก',
  'ต้นไม้บรรพกาล',
  'ยอดผลึกน้ำแข็ง'
];

const W3_2MOON_MAPS = [
  'ถ้ำวิญญาณครวญ',
  'ถ้ำธารน้ำแข็ง'
];

const ALL_W3_LIVE_MAPS = [...W3_2STAR_MAPS, ...W3_3STAR_MAPS, ...W3_2MOON_MAPS];

function extractBlock(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `Start marker not found: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.ok(e > s, `End marker not found: ${endMarker}`);
  return src.slice(s, e);
}

function loadAppMapHelpers() {
  const block = extractBlock(
    APP_JS,
    'const PLAN_MAP_OPTIONS = [',
    'let worldAtlasLoadedOnce = false;'
  );
  const ctx = {
    escapeHTML: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c])),
    document: { querySelectorAll: () => [] },
    window: {}
  };
  vm.runInNewContext(
    `${block}\nglobalThis.__out = { PLAN_MAP_OPTIONS, buildTargetMapOptionsHtml, formatAtlasZoneBadge, mergeWorldAtlasIntoPlanMapOptions };`,
    ctx
  );
  return ctx.__out;
}

function loadMapLevelLabels(src, indent = '') {
  const block = extractBlock(src, `${indent}const MAP_LEVEL_LABELS = {`, `\n${indent}};`);
  const ctx = {};
  vm.runInNewContext(`${block}\n${indent}};\nglobalThis.MAP_LEVEL_LABELS = MAP_LEVEL_LABELS;`, ctx);
  return ctx.MAP_LEVEL_LABELS;
}

function loadServerAtlasHelpers() {
  const block = extractBlock(
    SERVER_JS,
    'const WORLD_ATLAS_CACHE =',
    'async function getWorldAtlas()'
  );
  const ctx = {
    path,
    __dirname: MANAGER_DIR
  };
  vm.runInNewContext(
    `${block}\nglobalThis.__atlas = { WORLD_NAMES, DEFAULT_WORLD_ATLAS_ZONES, normalizeWorldAtlasZones };`,
    ctx
  );
  return ctx.__atlas;
}

test('PLAN_MAP_OPTIONS and #p-target-map-select contain all W3 live maps, Sandcliff Caves, and W1 boss maps', () => {
  const { PLAN_MAP_OPTIONS, buildTargetMapOptionsHtml } = loadAppMapHelpers();
  const flatValues = new Set();
  for (const grp of PLAN_MAP_OPTIONS) {
    for (const m of (grp.maps || [])) flatValues.add(m.value);
  }
  for (const nm of [...SANDCLIFF_MAPS, ...W2_STAR_MAPS, ...ALL_W3_LIVE_MAPS, 'บัลลังก์ราชาลิช', 'สุสานฟาโรห์']) {
    assert.ok(flatValues.has(nm), `Missing in PLAN_MAP_OPTIONS: ${nm}`);
  }
  // #p-target-map-select now renders via buildTargetMapOptionsHtml() (single source of truth)
  assert.match(APP_JS, /<select id="p-target-map-select" class="p-select">\s*\$\{buildTargetMapOptionsHtml\(\)\}\s*<\/select>/);
  const html = buildTargetMapOptionsHtml();
  for (const nm of [...SANDCLIFF_MAPS, ...ALL_W3_LIVE_MAPS]) {
    assert.ok(html.includes(`value="${nm}"`), `Missing <option> value="${nm}" in #p-target-map-select HTML`);
  }
  for (const nm of W3_2STAR_MAPS) assert.ok(html.includes(`${nm} (`) && html.includes('⭐⭐'), `Missing ⭐⭐ badge for ${nm}`);
  for (const nm of W3_3STAR_MAPS) assert.ok(html.includes('⭐⭐⭐'), `Missing ⭐⭐⭐ badge for ${nm}`);
  for (const nm of W3_2MOON_MAPS) assert.ok(html.includes('🌙🌙'), `Missing 🌙🌙 badge for ${nm}`);
});

test('mergeWorldAtlasIntoPlanMapOptions adds live zones and skips draft zones without mapId', () => {
  const { PLAN_MAP_OPTIONS, mergeWorldAtlasIntoPlanMapOptions } = loadAppMapHelpers();
  const added = mergeWorldAtlasIntoPlanMapOptions({
    worlds: { 1: 'Aetheria', 2: 'ดินแดนรูน', 3: 'อาณาจักรฟ้าแตก', 4: 'แดนปีศาจ' },
    zones: [
      { mapId: 'w3_flower_meadow', mapName: 'ทุ่งดอกไม้ชายป่า', world: 3, level: [200, 206], stars: 2 },
      { id: 'w3_orc_fortress', mapName: 'ป้อมศึกออค', world: 3, level: [235, 242], moons: 3 },
      { mapId: 'w3_draft_flag', mapName: 'แมพร่าง', world: 3, level: [240, 248], draft: true },
      { mapId: 'w4_a1', mapName: 'ทุ่งปีศาจชั้นนอก', world: 4, level: [250, 260], stars: 3 }
    ]
  });
  assert.equal(added, 1);
  const flat = PLAN_MAP_OPTIONS.flatMap(g => g.maps);
  assert.ok(flat.some(m => m.value === 'ทุ่งปีศาจชั้นนอก' && m.label.includes('⭐⭐⭐')));
  assert.ok(!flat.some(m => m.value === 'ป้อมศึกออค'));
  assert.ok(!flat.some(m => m.value === 'แมพร่าง'));
});

test('MAP_LEVEL_LABELS in both card_market_api.js and public/card_manager.js include caves, W2 stars/bosses, and all 12 W3 maps', () => {
  const apiLabels = loadMapLevelLabels(CARD_MARKET_API_JS, '');
  const uiLabels = loadMapLevelLabels(CARD_MANAGER_JS, '  ');
  const required = [...SANDCLIFF_MAPS, ...W2_STAR_MAPS, ...W2_EXTRA_MAPS, ...ALL_W3_LIVE_MAPS];
  for (const nm of required) {
    assert.ok(apiLabels[nm], `Missing in card_market_api.js MAP_LEVEL_LABELS: ${nm}`);
    assert.ok(uiLabels[nm], `Missing in card_manager.js MAP_LEVEL_LABELS: ${nm}`);
    assert.equal(apiLabels[nm], uiLabels[nm], `Label mismatch for ${nm}`);
  }
  for (const nm of W3_2STAR_MAPS) assert.match(apiLabels[nm], /⭐⭐(?!⭐)/);
  for (const nm of W3_3STAR_MAPS) assert.match(apiLabels[nm], /⭐⭐⭐/);
  for (const nm of W3_2MOON_MAPS) assert.match(apiLabels[nm], /🌙🌙/);
});

test('server.js getWorldAtlas helpers filter drafts properly and preserve live designStatus:draft zones', () => {
  const { WORLD_NAMES, DEFAULT_WORLD_ATLAS_ZONES, normalizeWorldAtlasZones } = loadServerAtlasHelpers();
  assert.equal(WORLD_NAMES[3], 'อาณาจักรฟ้าแตก');
  assert.equal(DEFAULT_WORLD_ATLAS_ZONES.filter(z => z.world === 3).length, 12);
  assert.equal(DEFAULT_WORLD_ATLAS_ZONES.filter(z => z.world === 1).length, 3);

  const normalized = normalizeWorldAtlasZones([
    { mapId: 'rune_woods', mapName: 'ป่ารูนใต้', world: 2, level: [152, 157], star: true, designStatus: 'draft' },
    { mapId: 'w3_ghost_cave', mapName: 'ถ้ำวิญญาณครวญ', world: 3, type: 'dungeon', level: [210, 217], star: true, stars: 2, moons: 2 },
    { id: 'w3_orc_fortress', mapName: 'ป้อมศึกออค', world: 3, level: [235, 242], moons: 3 },
    { mapId: 'fake_draft', mapName: 'Draft', world: 3, draft: true }
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].mapId, 'rune_woods');
  assert.equal(normalized[1].mapId, 'w3_ghost_cave');
  assert.equal(normalized[1].moons, 2);
  assert.equal(normalized[1].stars, 2);

  assert.match(SERVER_JS, /pathname === "\/api\/world-atlas"/);
  assert.match(SERVER_JS, /world_atlas_cache\.json/);
});

test('gear_builder.js allows minLevel up to 300 (does not clamp Lv.250 to 99)', () => {
  assert.ok(!/gb === 'lv'.*Math\.min\(99/.test(GEAR_BUILDER_JS), 'Found old Math.min(99) clamp in gear_builder.js');
  const matches = GEAR_BUILDER_JS.match(/Math\.min\(300,/g) || [];
  assert.equal(matches.length, 2, 'Expected both onChange and onInput gb=lv handlers to cap at 300');

  const onChangeMatch = GEAR_BUILDER_JS.match(/if \(t\.dataset\.gb === 'lv'\) \{ t\.value = Math\.min\(300,[^}]+\}/);
  const onInputMatch = GEAR_BUILDER_JS.match(/if \(t\.dataset\.gb === 'lv'\) \{ const st = stepById[^}]+\}/);
  assert.ok(onChangeMatch && onInputMatch);

  const stObj = { minLevel: 0 };
  const t = { dataset: { gb: 'lv', id: 's1' }, value: '250' };
  const ctx = { t, stepById: () => stObj };
  vm.runInNewContext(`${onChangeMatch[0]}\n${onInputMatch[0]}`, ctx);
  assert.equal(t.value, 250);
  assert.equal(stObj.minLevel, 250);

  t.value = '999';
  vm.runInNewContext(`${onChangeMatch[0]}\n${onInputMatch[0]}`, ctx);
  assert.equal(t.value, 300);
  assert.equal(stObj.minLevel, 300);
});

test('browser_mode.js strips both star and purple moon emojis from map names', () => {
  assert.match(BROWSER_MODE_JS, /replace\(\/\[⭐🌙\]\/g,\s*''\)/);
});

test('app.js Plan Script trigger targetLevel allows Lv.204-300 (no 200 cap) and future moons>2 label is clean', () => {
  assert.ok(!/field === 'targetLevel'.*Math\.min\(200/.test(APP_JS), 'Found old Math.min(200) cap on targetLevel in app.js');
  assert.match(APP_JS, /if \(field === 'targetLevel'\) planDraft\.targetLevel = Math\.max\(1, Math\.min\(300, parseInt\(val, 10\) \|\| 1\)\);/);
  assert.match(APP_JS, /max="300" value="\$\{parseInt\(t\.targetLevel, 10\) \|\| 1\}"/);

  const draftSetLine = APP_JS.match(/if \(field === 'targetLevel'\)[^\n]+/);
  assert.ok(draftSetLine);
  const ctx = { field: 'targetLevel', val: '238', planDraft: { targetLevel: 1 } };
  vm.runInNewContext(draftSetLine[0], ctx);
  assert.equal(ctx.planDraft.targetLevel, 238);
  ctx.val = '204';
  vm.runInNewContext(draftSetLine[0], ctx);
  assert.equal(ctx.planDraft.targetLevel, 204);
  ctx.val = '999';
  vm.runInNewContext(draftSetLine[0], ctx);
  assert.equal(ctx.planDraft.targetLevel, 300);

  const { PLAN_MAP_OPTIONS, mergeWorldAtlasIntoPlanMapOptions } = loadAppMapHelpers();
  const added = mergeWorldAtlasIntoPlanMapOptions({
    zones: [{ mapId: 'w3_orc_fortress', mapName: 'ป้อมศึกออค', world: 3, level: [235, 242], moons: 3 }]
  });
  assert.equal(added, 1);
  const grp = PLAN_MAP_OPTIONS.find(g => g.maps.some(m => m.value === 'ป้อมศึกออค'));
  assert.ok(grp && grp.group.includes('3 พระจันทร์ม่วง') && !grp.group.includes('210-225'));
});
