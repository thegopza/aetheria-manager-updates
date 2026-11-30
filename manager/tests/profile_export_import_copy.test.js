'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `Could not find ${signature}`);
  // First walk parameter list (...) to find the opening brace of the function body
  let pDepth = 0;
  let bodyStart = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') pDepth++;
    else if (ch === ')') {
      pDepth--;
      if (pDepth === 0) {
        bodyStart = src.indexOf('{', i + 1);
        break;
      }
    }
  }
  assert.ok(bodyStart > start, `Could not find body start for ${signature}`);
  let depth = 0;
  let end = -1;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) { escaped = true; continue; }
    if (!inSingle && !inDouble && !inTemplate) {
      if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
      if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > start, `Could not match closing brace for ${signature}`);
  return src.slice(start, end);
}

test('server.js export + appendNoOverwrite import preserves existing profiles, appends "copy" on duplicate names, and remaps creds/autosell/plans', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const buildFn = extractFunction(serverSrc, 'function buildLocalProfileBackupPayload(');
  const applyFn = extractFunction(serverSrc, 'function applyProfileBackupPayload(');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmhee-prof-copy-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });

    // Simulate PC A (source machine)
    let stateProfiles = [
      {
        id: 'profile_1',
        name: 'Client 1',
        account: 'pcA_user_1',
        lastCharName: 'ArcherA1',
        charClass: 'Hunter',
        debugPort: 38761,
        server: 'aetheria-main',
        isJailed: true,
        jailedAt: 1700000000000,
        deviceId: 'dev_pcA_1',
        machineId: 'mach_pcA',
        botConfig: { farmMap: 'ช่องเขาฟรอสต์พีค' }
      },
      {
        id: 'profile_2',
        name: 'Client 2',
        account: 'pcA_user_2',
        lastCharName: 'ArcherA2',
        charClass: 'Hunter',
        debugPort: 38762,
        server: 'aetheria-main',
        botConfig: { farmMap: 'ซากโบราณสถาน' }
      },
      {
        id: 'profile_3',
        name: 'Client 99',
        account: 'pcA_user_3',
        lastCharName: 'MerchantA3',
        charClass: 'Blacksmith',
        debugPort: 38799,
        server: 'aetheria-main'
      }
    ];
    const credStore = new Map([
      ['profile_1', 'pass_A1'],
      ['profile_2', 'pass_A2'],
      ['profile_3', 'pass_A3']
    ]);
    let plansStore = {
      profiles: [
        { id: 'plan_pcA_custom', name: 'PC A Frost Peak Plan', triggers: [{ id: 't1', type: 'base_level', targetLevel: 50, actions: [] }] }
      ],
      assignments: {
        profile_1: 'plan_pcA_custom'
      }
    };
    const asPath = path.join(tmpDir, 'data', 'autosell_configs.json');
    fs.writeFileSync(asPath, JSON.stringify({
      profile_1: { enabled: true, sellJunk: true, keepCards: true }
    }, null, 2), 'utf8');

    const authWritten = [];
    const ctx = {
      __dirname: tmpDir,
      fs,
      path,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Set,
      Map,
      Array,
      Object,
      JSON,
      RegExp,
      loadProfiles: () => stateProfiles,
      saveProfiles: (arr) => { stateProfiles = arr; },
      loadDeletedProfileIds: () => new Set(),
      unmarkDeletedProfileIds: () => {},
      isUntouchedDefaultMockProfiles: () => false,
      getEffectiveDeviceNickname: () => 'PC-A-เครื่องหลัก',
      humanCheckSolver: { loadSettings: () => ({ hwidCode: 'HWID_PCA' }) },
      credentials: {
        getPassword: (id) => credStore.get(id) || '',
        setPassword: (id, pw) => { credStore.set(id, pw); }
      },
      writeCleanProfileAuthStorage: (id, info) => { authWritten.push({ id, ...info }); },
      loadPlans: () => plansStore,
      savePlans: (pl) => { plansStore = pl; },
      console
    };
    vm.createContext(ctx);
    vm.runInContext(`${buildFn}\n${applyFn}`, ctx);

    // 1. Export all profiles from PC A
    const exportedFromPcA = ctx.buildLocalProfileBackupPayload({ includeDuplicateAccounts: true });
    assert.equal(exportedFromPcA.format, 'pmhee-aetheria-profile-backup-v1');
    assert.equal(exportedFromPcA.profiles.length, 3);
    assert.equal(exportedFromPcA.credentials.profile_1.password, 'pass_A1');
    assert.equal(exportedFromPcA.autosellConfigs.profile_1.keepCards, true);
    assert.equal(exportedFromPcA.planAssignments.profile_1, 'plan_pcA_custom');
    assert.equal(exportedFromPcA.planDefinitions.length, 1);

    // 2. Switch context to PC B (already has its own Client 1 & Client 2 on ports 38761 & 38762!)
    stateProfiles = [
      {
        id: 'profile_1',
        name: 'Client 1',
        account: 'pcB_original_1',
        lastCharName: 'OriginalCharB1',
        debugPort: 38761,
        server: 'aetheria-main'
      },
      {
        id: 'profile_b2',
        name: 'client 2', // case-insensitive collision test!
        account: 'pcB_original_2',
        lastCharName: 'OriginalCharB2',
        debugPort: 38762,
        server: 'aetheria-main'
      }
    ];
    credStore.clear();
    credStore.set('profile_1', 'pass_B1_KEEP');
    credStore.set('profile_b2', 'pass_B2_KEEP');
    plansStore = {
      profiles: [{ id: 'plan_pcB_existing', name: 'PC B Existing Plan', triggers: [] }],
      assignments: { profile_1: 'plan_pcB_existing' }
    };
    fs.writeFileSync(asPath, JSON.stringify({
      profile_1: { enabled: true, keepOriginalB1: true }
    }, null, 2), 'utf8');
    authWritten.length = 0;

    // 3. Import PC A backup into PC B with appendNoOverwrite: true
    const res1 = ctx.applyProfileBackupPayload(exportedFromPcA, {
      explicitUserImport: true,
      appendNoOverwrite: true
    });
    assert.equal(res1.appended, true);
    assert.equal(res1.restoredProfiles, 3);
    assert.equal(res1.renamedCount, 2, 'Client 1 and Client 2 must be renamed; Client 99 must stay Client 99');
    assert.equal(res1.restoredCredentials, 3);
    assert.equal(stateProfiles.length, 5);

    // Existing PC B profiles must be 100% untouched
    assert.equal(stateProfiles[0].id, 'profile_1');
    assert.equal(stateProfiles[0].name, 'Client 1');
    assert.equal(stateProfiles[0].account, 'pcB_original_1');
    assert.equal(stateProfiles[0].debugPort, 38761);
    assert.equal(credStore.get('profile_1'), 'pass_B1_KEEP');

    assert.equal(stateProfiles[1].id, 'profile_b2');
    assert.equal(stateProfiles[1].name, 'client 2');
    assert.equal(stateProfiles[1].account, 'pcB_original_2');
    assert.equal(stateProfiles[1].debugPort, 38762);
    assert.equal(credStore.get('profile_b2'), 'pass_B2_KEEP');

    // Imported profiles appended with copy suffix on duplicates
    const imp1 = stateProfiles[2];
    const imp2 = stateProfiles[3];
    const imp3 = stateProfiles[4];
    assert.equal(imp1.name, 'Client 1 copy');
    assert.equal(imp2.name, 'Client 2 copy');
    assert.equal(imp3.name, 'Client 99');
    assert.notEqual(imp1.id, 'profile_1');
    assert.equal(imp1.account, 'pcA_user_1');
    assert.equal(credStore.get(imp1.id), 'pass_A1');
    assert.equal(credStore.get(imp2.id), 'pass_A2');
    assert.equal(credStore.get(imp3.id), 'pass_A3');
    assert.equal(imp1.botConfig.farmMap, 'ช่องเขาฟรอสต์พีค');

    // All 5 debugPorts and 5 IDs must be strictly unique
    const allPorts = new Set(stateProfiles.map(p => p.debugPort));
    const allIds = new Set(stateProfiles.map(p => p.id));
    assert.equal(allPorts.size, 5, 'Every profile must have a unique debugPort');
    assert.equal(allIds.size, 5, 'Every profile must have a unique id');

    // Machine-bound & jail fields must be stripped on imported profile
    assert.equal(imp1.isJailed, undefined);
    assert.equal(imp1.jailedAt, undefined);
    assert.equal(imp1.deviceId, undefined);
    assert.equal(imp1.machineId, undefined);
    assert.equal(imp1.loginSyncPending, true);

    // Auth storage written for all 3 imported profiles under their NEW IDs
    assert.equal(authWritten.length, 3);
    assert.equal(authWritten[0].id, imp1.id);
    assert.equal(authWritten[0].username, 'pcA_user_1');
    assert.equal(authWritten[0].password, 'pass_A1');

    // Autosell config preserved for PC B profile_1 AND remapped to imp1.id
    const savedAs = JSON.parse(fs.readFileSync(asPath, 'utf8'));
    assert.equal(savedAs.profile_1.keepOriginalB1, true);
    assert.equal(savedAs[imp1.id].keepCards, true);

    // Plans preserved for PC B AND PC A custom plan added & assigned to imp1.id
    assert.equal(plansStore.profiles.length, 2);
    assert.equal(plansStore.assignments.profile_1, 'plan_pcB_existing');
    assert.equal(plansStore.assignments[imp1.id], 'plan_pcA_custom');

    // 4. Importing the SAME backup a second time creates "copy 2" / "copy" without colliding
    const res2 = ctx.applyProfileBackupPayload(exportedFromPcA, {
      explicitUserImport: true,
      appendNoOverwrite: true
    });
    assert.equal(res2.restoredProfiles, 3);
    assert.equal(res2.renamedCount, 3);
    assert.equal(stateProfiles.length, 8);
    assert.equal(stateProfiles[5].name, 'Client 1 copy 2');
    assert.equal(stateProfiles[6].name, 'Client 2 copy 2');
    assert.equal(stateProfiles[7].name, 'Client 99 copy');
    assert.equal(new Set(stateProfiles.map(p => p.debugPort)).size, 8);
    assert.equal(new Set(stateProfiles.map(p => p.id)).size, 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('app.js analyzeImportText & parseCredentialsTxtToBackup(appendNoOverwrite=true) preview copy renames accurately', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const parseTxtFn = extractFunction(appSrc, 'function parseCredentialsTxtToBackup(');
  const analyzeFn = extractFunction(appSrc, 'function analyzeImportText(');

  const ctx = {
    Date,
    Math,
    Number,
    String,
    Set,
    Array,
    RegExp,
    JSON,
    parseInt,
    currentProfiles: [
      { id: 'p1', name: 'Client 1', account: 'existing_1', debugPort: 38761 },
      { id: 'p2', name: 'Client 2', account: 'existing_2', debugPort: 38762 }
    ]
  };
  vm.createContext(ctx);
  vm.runInContext(`${parseTxtFn}\n${analyzeFn}`, ctx);

  // Test JSON client backup detection & duplicate name preview
  const jsonBackup = JSON.stringify({
    format: 'pmhee-aetheria-profile-backup-v1',
    machineName: 'PC-FARM-01',
    profiles: [
      { id: 'a1', name: 'Client 1', username: 'u1', password: 'pw1' },
      { id: 'a2', name: 'Client 2', username: 'u2', password: 'pw2' },
      { id: 'a3', name: 'Client 3', username: 'u3', password: 'pw3' }
    ]
  });
  const infoJson = ctx.analyzeImportText(jsonBackup, true);
  assert.equal(infoJson.kind, 'client_backup');
  assert.equal(infoJson.source, 'json');
  assert.equal(infoJson.count, 3);
  assert.equal(infoJson.credCount, 3);
  assert.equal(infoJson.duplicateCount, 2);
  assert.deepEqual(Array.from(infoJson.sampleRenames), ['Client 1 → Client 1 copy', 'Client 2 → Client 2 copy']);

  // Test Save List preset detection
  const presetJson = JSON.stringify({ presets: [{ id: 'pr1', name: 'Hunter Frost' }] });
  const infoPreset = ctx.analyzeImportText(presetJson, true);
  assert.equal(infoPreset.kind, 'preset');
  assert.equal(infoPreset.count, 1);

  // Test .txt credentials import with appendNoOverwrite=true never reuses existing ID even for same account
  const txt = [
    'ลำดับ | ชื่อจอ | ตัวละคร | อาชีพ | พอร์ต | ID | Password',
    '1 | Client 1 | CharX | Hunter | 38761 | existing_1 | newpass1'
  ].join('\n');
  const txtParsed = ctx.parseCredentialsTxtToBackup(txt, { appendNoOverwrite: true });
  assert.equal(txtParsed.profiles.length, 1);
  assert.notEqual(txtParsed.profiles[0].id, 'p1', 'appendNoOverwrite=true must not reuse existing profile id');
  assert.notEqual(txtParsed.profiles[0].profile.debugPort, 38761, 'appendNoOverwrite=true must not reuse existing port');
});
