import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../js/app.mjs', import.meta.url), 'utf8');
const personaImport = readFileSync(new URL('../js/persona-import.mjs', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const sharedUi = readFileSync(new URL('../js/shared-sessions-ui.mjs', import.meta.url), 'utf8');

test('startup sync updates every picker mode button without throwing', () => {
  const match = app.match(/function syncPickerMode\(\) \{([\s\S]*?)\n\}/);
  assert.ok(match, 'syncPickerMode exists');
  assert.match(
    match[1],
    /for\s*\(const button of \$\$\('\[data-picker-mode\]'\)\)/,
    'all matching buttons must use querySelectorAll via $$',
  );
  assert.doesNotMatch(
    match[1],
    /for\s*\(const button of \$\('\[data-picker-mode\]'\)\)/,
    'a single HTMLElement is not iterable',
  );
  assert.match(app, /function syncControls\(\) \{[\s\S]*?syncPickerMode\(\);[\s\S]*?\}/);
  assert.equal((html.match(/data-picker-mode=/g) || []).length, 3, 'all, sync, and original filters exist');
  assert.match(html, /data-picker-mode="sync"[^>]*>同期<\/button>/);
  assert.match(html, /data-picker-mode="original"[^>]*>オリ<\/button>/);
});


test('deleting an added persona protects persisted personal and active shared parties', () => {
  const deleteStart = app.indexOf('function deleteLocalPersona(key)');
  const deleteEnd = app.indexOf('\nfunction choosePersona(', deleteStart);
  const deletion = app.slice(deleteStart, deleteEnd);
  assert.ok(deleteStart >= 0 && deleteEnd > deleteStart);
  assert.match(deletion, /window\.sharedPartySession\?\.isActive/);
  assert.match(deletion, /window\.sharedPartySession\.personalPartySnapshot/);
  assert.match(deletion, /savedPersonalKeys\.some\(\(entry\) =>/);
  assert.match(deletion, /const storedParty = readStored\(\)\?\.party/);
  assert.match(deletion, /persistedPartyKeys\.includes\(key\)/);
  assert.ok(
    deletion.indexOf('savedPersonalKeys.some') < deletion.indexOf('saveLocalPersonas('),
    'protect the saved lineup before mutating the local persona library',
  );
  assert.ok(
    deletion.indexOf('persistedPartyKeys.includes(key)') < deletion.indexOf('saveLocalPersonas('),
    'protect the stored party even when the current URL displays a different party',
  );
});

test('UI documents the local persona library cap separately from party and collaboration caps', () => {
  assert.match(html, /追加人格ライブラリの上限は、このブラウザにつき最大300件/);
  assert.match(html, /1つの編成に配置できる人格は最大20名/);
  assert.match(html, /新規ルームはルームマスターを含め6名で開始/);
  assert.match(html, /ルームマスターは最大20名まで変更できます/);
  assert.match(html, /上限は既存分を含め最大300件です/);
});

test('manual and LBT imports do not bypass the local-persona cap through memory-only fallback', () => {
  const manualStart = app.indexOf('function saveManualPersonaFromDialog()');
  const manualEnd = app.indexOf('\nfunction renderPickerList(', manualStart);
  const manual = app.slice(manualStart, manualEnd);
  assert.ok(manualStart >= 0 && manualEnd > manualStart);
  assert.match(manual, /failure\?\.code === 'LOCAL_PERSONA_LIMIT'/);
  assert.ok(
    manual.indexOf("failure?.code === 'LOCAL_PERSONA_LIMIT'") < manual.indexOf('state.localPersonas = [...state.localPersonas.filter'),
    'manual persona creation must reject the cap before memory-only fallback',
  );

  const importStart = app.indexOf('function applyLbtPersonaImport()');
  const importEnd = app.indexOf('\nfunction renderManualSkillFields(', importStart);
  const importer = app.slice(importStart, importEnd);
  assert.ok(importStart >= 0 && importEnd > importStart);
  assert.match(importer, /error\?\.code === 'LOCAL_PERSONA_LIMIT'/);
  assert.ok(
    importer.indexOf("error?.code === 'LOCAL_PERSONA_LIMIT'") < importer.indexOf('mergeLocalPersonasInMemory(selected)'),
    'LBT import must reject the cap before memory-only fallback',
  );
});

test('shared persona snapshots warn once when local persistence fails and recover after a successful save', () => {
  const start = app.indexOf('function applySharedPartySnapshot(');
  const end = app.indexOf('\nfunction currentPartySnapshotSize()', start);
  const snapshot = app.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(snapshot, /state\.localPersonas = saveLocalPersonas\(browserStorage\(\), nextLocal\)/);
  assert.match(snapshot, /sharedPersonaPersistenceWarningShown = false/);
  assert.match(snapshot, /state\.localPersonas = nextLocal/);
  assert.match(snapshot, /if \(incoming\.length && !sharedPersonaPersistenceWarningShown\)/);
  assert.match(snapshot, /共有の追加人格をブラウザに保存できませんでした/);
  assert.ok(
    snapshot.indexOf('state.localPersonas = nextLocal') < snapshot.indexOf('showToast('),
    'keep the validated remote copy usable in the current tab even when persistence fails',
  );
});

test('saveState warns once when a local-only lineup cannot be persisted and clears the warning after recovery', () => {
  const start = app.indexOf('function saveState()');
  const end = app.indexOf('\nfunction init(', start);
  const save = app.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(save, /let storageSaved = false/);
  assert.match(save, /storageSaved = true/);
  assert.match(save, /hasLocalOnlySnapshot/);
  assert.match(save, /localOnlyPersistenceWarningShown/);
  assert.match(save, /追加人格を含む編成はURLに退避できない/);
  assert.ok(
    save.indexOf('localStorage.setItem(STORAGE_KEY') < save.indexOf('hasLocalOnlySnapshot'),
    'check persistence before silently omitting the lineup from URL fallback',
  );
});

test('LBT identity imports save active-party snapshot changes and block read-only visual divergence', () => {
  const start = app.indexOf('function applyLbtPersonaImport()');
  const end = app.indexOf('\nfunction renderManualSkillFields(', start);
  const importer = app.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(importer, /sharedSession\?\.isActive && !sharedSession\.canEdit\(\)/);
  assert.match(importer, /wouldChangeSharedIdentity/);
  assert.match(importer, /閲覧中の共有編成で使用している人格は更新できません/);
  assert.ok(
    importer.indexOf('const wouldChangeSharedIdentity') < importer.indexOf('importLocalPersonas(browserStorage(), selected)'),
    'read-only sessions must reject an overwrite before persisting local data',
  );
  assert.ok(
    importer.indexOf('renderAll();') < importer.indexOf('sharedSession.onPartyChanged()'),
    'notify the shared save controller after an editable active-party identity is refreshed',
  );
});

test('copied TSV cells are escaped against spreadsheet formula interpretation', () => {
  assert.match(app, /escapeSpreadsheetCell,/);
  assert.match(app, /row\.map\(escapeSpreadsheetCell\)/);
  assert.doesNotMatch(app, /row\.map\(\(value\) => String\(value \?\? ''\)\.replace\(/);
});

test('numbered color strip maps indices above the unchanged 4px S0-S4 bar', () => {
  assert.match(html, /色帯の上にある数字0〜4は、左からS0→S4/);
  assert.match(app, /const stripLabels = persona\.slots\.map\(\(skillSlot, index\)/);
  assert.match(app, /class="color-strip-indexes" aria-hidden="true">\$\{stripLabels\}/);
  assert.match(app, /class="color-strip" role="img" aria-label="色帯上の数字0〜4は、左からS0〜S4/);
  assert.match(styles, /\.color-strip-indexes \{[\s\S]*?display: flex;[\s\S]*?\.color-strip \{\s*display: flex;\s*height: 4px;/);
  assert.match(styles, /\.color-strip-wrap \{\s*margin: -3px 0 1px;[\s\S]*?\.color-strip \{\s*display: flex;\s*height: 4px;[\s\S]*?margin: 0;/);
  assert.doesNotMatch(app, /color-strip-slot/);
  assert.doesNotMatch(styles, /color-strip-slot/);
});
test('passive resource costs and skill-specific resource sorting are wired into the UI', () => {
  assert.match(html, /id="skill-sort-slot"/);
  assert.match(html, /資源色ソートの対象スキル/);
  assert.match(app, /function renderPassiveCondition\(condition\)/);
  assert.match(app, /class="passive-sin"/);
  assert.match(app, /state\.skillSortSlot/);
  assert.match(app, /sortParty\(state\.party, state\.partySort, state\.selectedSin, state\.map, state\.skillSortSlot\)/);
  assert.match(styles, /\.passive-sin \{/);
});

test('party member PL names persist in the matrix and detail cards show speed and resistances instead of HP/SAN', () => {
  const matrixStart = app.indexOf('function renderMatrix()');
  const partyStart = app.indexOf('function renderParty()');
  const partyEnd = app.indexOf('function syncControls()', partyStart);
  const detail = app.slice(partyStart, partyEnd);
  const saveStart = app.indexOf('function saveState()');
  const saveEnd = app.indexOf('function readUrlKeys()', saveStart);
  const save = app.slice(saveStart, saveEnd);
  assert.ok(matrixStart >= 0 && partyStart > matrixStart && partyEnd > partyStart);
  assert.match(app.slice(matrixStart, partyStart), /entry\.playerName \|\| entry\.addedByDisplayName \|\| 'PL未設定'/);
  assert.match(detail, /data-player-name-index/);
  assert.match(detail, /persona\.speed/);
  assert.match(detail, /persona\.resSlash/);
  assert.match(detail, /persona\.resPierce/);
  assert.match(detail, /persona\.resBlunt/);
  assert.doesNotMatch(detail, /<dt>HP<\/dt>|<dt>SAN<\/dt>/);
  assert.match(save, /playerName: sanitizePlayerName\(entry\.playerName\)/);
  assert.match(app, /getPartyEntries: \(\) => state\.party\.map/);
  assert.match(app, /assignmentOnly: true/);
  // Per-slot player names survive repeated persona keys.
  assert.match(app, /takeSnapshot\(entry\.key\)/);
  assert.match(styles, /\.card-player-input/);
  assert.match(styles, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
});

test('PL-name edit uses the normal persistence and shared-session save path', () => {
  const start = app.indexOf("$('#party-cards').addEventListener('change'");
  const end = app.indexOf("$('#reset-party').addEventListener", start);
  const handler = app.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(handler, /data-player-name-index/);
  assert.match(handler, /entry\.playerName = sanitizePlayerName\(input\.value\)/);
  assert.match(handler, /saveState\(\)/);
  assert.match(handler, /renderMatrix\(\)/);
  // PL names are a per-participant label, so the guard is the label capability.
  assert.match(handler, /canEditPersonaLabels\(\)/);
  assert.doesNotMatch(handler, /renderAll\(\)/, 'do not replace the input/button while the user is clicking away');
});

test('persona picker refreshes LBT sync data and keeps the original catalog identity beside its synced variant', () => {
  const openStart = app.indexOf('function openPicker(index)');
  const openEnd = app.indexOf('function renderLbtImportCandidates()', openStart);
  const openPicker = app.slice(openStart, openEnd);
  const syncStart = app.indexOf('function refreshSelectedLbtPersonaData()');
  const syncEnd = app.indexOf('function personaSnapshotForShare', syncStart);
  const syncRefresh = app.slice(syncStart, syncEnd);
  const pickerStart = app.indexOf('function renderPickerList()');
  const pickerEnd = app.indexOf('function deleteLocalPersona', pickerStart);
  const picker = app.slice(pickerStart, pickerEnd);
  assert.ok(openStart >= 0 && openEnd > openStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart);
  assert.ok(pickerStart >= 0 && pickerEnd > pickerStart);
  assert.ok(openPicker.indexOf('refreshSelectedLbtPersonaData()') < openPicker.indexOf('renderPickerList()'));
  assert.match(syncRefresh, /discoverLbtPersonaCandidates\(/);
  assert.match(syncRefresh, /importLocalPersonas\(/);
  assert.match(syncRefresh, /localPersonaPickerSignature\(existing\) !== localPersonaPickerSignature\(candidate\)/);
  assert.doesNotMatch(picker, /syncedIdentityKeys/);
  assert.match(picker, /state\.pickerMode === 'sync' && persona\.variantType !== 'sync'/);
  assert.match(picker, /state\.pickerMode === 'original' && persona\.variantType === 'sync'/);
  assert.match(picker, /persona\.variantType === 'sync' \? '同期' : 'オリ'/);
  assert.match(picker, /同期・創作人格|同期データ/);
  assert.match(personaImport, /byKey\.delete\(previousKey\)/);
});

test('persona detail resource summaries show all seven sins including explicit zero counts', () => {
  const partyStart = app.indexOf('function renderParty()');
  const partyEnd = app.indexOf('function syncControls()', partyStart);
  const detail = app.slice(partyStart, partyEnd);
  assert.match(detail, /const resources = \[\.\.\.SIN_ORDER\]/);
  assert.match(detail, /counts\[sin\] === 0 \? ' is-zero' : ''/);
  assert.match(detail, /class="card-resources" aria-label="大罪資源内訳"/);
  assert.match(styles, /\.res-chip\.is-zero \{/);
  assert.doesNotMatch(detail, /SIN_ORDER\s*\.filter\(\(sin\) => counts\[sin\] > 0\)/);
});


test('derived skill names appear in persona details and survive shared snapshots', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261027111058_preserve_derived_skill_names.sql', import.meta.url), 'utf8');
  assert.match(app, /slot-derived-names/);
  assert.match(app, /derivedNames: \[\.\.\.\(slot\.derivedNames \|\| \[\]\)\]/);
  assert.match(personaImport, /Array\.isArray\(slot\.derivedNames\)/);
  assert.match(styles, /\.slot-derived-names \{/);
  assert.match(migration, /'derivedNames',\s*to_jsonb\(v_derived_names\)/);
});


test('desktop board fits one viewport and reveals one selected persona while mobile retains the full list', () => {
  assert.match(html, /class="panel matrix-panel"/);
  assert.match(html, /class="panel party-panel"/);
  assert.match(html, /id="party-title">選択人格の詳細/);
  assert.match(app, /selectedDetailKey/);
  assert.match(app, /data-action="select-persona"/);
  assert.match(app, /class="passive" title=/);
  assert.match(styles, /@media \(min-width: 1120px\) and \(min-height: 720px\)/);
  assert.match(styles, /grid-template-areas:[\s\S]*?"matrix party"/);
  assert.match(styles, /html,[\s\S]*?body \{[\s\S]*?height: 100%;[\s\S]*?overflow: hidden;/);
  assert.match(styles, /\.persona-card:not\(\.is-selected-detail\) \{\s*display: none;/);
  assert.match(styles, /@media \(max-width: 640px\)[\s\S]*?\.persona-card:not\(\.is-selected-detail\) \{\s*display: flex;/);
});


test('desktop typography overrides raise matrix, toolbar, controls, chips, and supporting labels to a readable scale', () => {
  const start = styles.lastIndexOf('/* Desktop readability correction:');
  assert.ok(start >= 0, 'the final desktop readability correction is present');
  const desktop = styles.slice(start);
  assert.match(desktop, /@media \(min-width: 1120px\)/);
  assert.match(desktop, /\.matrix \{\s*font-size: \.82rem;/);
  assert.match(desktop, /\.matrix thead th,[\s\S]*?font-size: \.78rem;/);
  assert.match(desktop, /\.member-label \{\s*font-size: \.76rem;/);
  assert.match(desktop, /\.resource-name \{\s*font-size: \.9rem;/);
  assert.match(desktop, /\.control label,[\s\S]*?font-size: \.8rem;/);
  assert.match(desktop, /\.shared-join-choice \.hint \{\s*font-size: \.8rem;/);
  assert.match(desktop, /\.stats dd \{\s*font-size: \.92rem;/);
  assert.doesNotMatch(desktop, /font-size:\s*\.5[0-9]rem/);
});

test('typography audit keeps supporting text and compact desktop labels above the tiny-text range', () => {
  const auditStart = styles.lastIndexOf('/* Typography audit:');
  assert.ok(auditStart >= 0, 'the audited type scale is documented at the end of the stylesheet');
  const audit = styles.slice(auditStart);
  assert.match(audit, /\.hint \{\s*font-size: \.8rem;/);
  assert.match(audit, /\.matrix \{\s*font-size: \.76rem;/);
  assert.match(audit, /\.matrix thead th \{\s*font-size: \.7rem;/);
  assert.match(audit, /\.member-label,\s*\.slot-chip[\s\S]*?font-size: \.7rem;/);
  assert.match(audit, /\.shared-panel:not\(\.is-open\) \.shared-panel-toggle \{\s*font-size: \.76rem;/);
  assert.doesNotMatch(audit, /font-size:\s*\.5[0-9]rem/);
});


test('desktop roster management dropdown is not clipped by the one-screen controls panel', () => {
  const desktopStart = styles.indexOf('@media (min-width: 1120px) and (min-height: 720px)');
  assert.ok(desktopStart >= 0, 'the one-screen desktop layout exists');
  const desktop = styles.slice(desktopStart);
  assert.match(html, /<details class="toolbar-more">[\s\S]*?<summary>編成管理<\/summary>[\s\S]*?class="toolbar-more-menu"/);
  assert.match(styles, /\.toolbar-more-menu \{[\s\S]*?position: absolute[\s\S]*?z-index: 30/);
  assert.match(desktop, /main > \.controls \{\s*overflow: visible;\s*z-index: 40;/);
  assert.match(desktop, /\.toolbar-more \{\s*z-index: 41;/);
});




test('the full persona-name matrix cell opens details, including its padding area', () => {
  const start = styles.lastIndexOf('/* The entire persona-name cell is the detail-selection target');
  assert.ok(start >= 0, 'full-cell hit area styling is present');
  const hitArea = styles.slice(start);
  const clickStart = app.indexOf('function handleClick(event)');
  const clickEnd = app.indexOf('function renderAll()', clickStart);
  assert.ok(clickStart >= 0 && clickEnd > clickStart, 'the delegated click handler exists');
  const clickHandler = app.slice(clickStart, clickEnd);
  assert.ok(app.includes('<th scope="row" class="member"><button type="button" class="matrix-persona-select" data-action="select-persona"'));
  assert.ok(clickHandler.includes("event.target.closest('[data-action]')"));
  assert.ok(clickHandler.includes("case 'select-persona':"));
  assert.ok(clickHandler.includes('state.selectedDetailKey = action.dataset.key'));
  assert.ok(hitArea.includes('.matrix tbody th.member {\n  padding: 0;'));
  assert.ok(hitArea.includes('width: 100%;'));
  assert.ok(hitArea.includes('height: 100%;'));
  assert.ok(hitArea.includes('min-height: 100%;'));
  assert.ok(hitArea.includes('padding: 6px 6px 6px 10px;'));
  assert.ok(hitArea.includes('.matrix-persona-select:hover'));
  assert.ok(hitArea.includes('.matrix-persona-select:focus-visible'));
  assert.ok(hitArea.includes('outline: 2px solid var(--gold-hi);'));
  assert.ok(hitArea.includes('@media (min-width: 1120px) and (min-height: 720px)'));
  assert.ok(hitArea.includes('.matrix-persona-select {\n    padding: 0 6px;'));
});

test('a shared link never paints the personal board before the route resolves', () => {
  const bootStart = app.indexOf('async function boot()');
  const boot = app.slice(bootStart, app.indexOf('\nboot();', bootStart));
  assert.ok(bootStart >= 0);
  // The placeholder replaces the board only when the URL already carries a route.
  assert.match(boot, /const deferBoard = hasPendingSharedRoute\(\)/);
  assert.match(boot, /init\(await response\.json\(\), \{ deferBoard \}\)/);
  // The controller reveals the personal board only when the route did not claim it.
  assert.match(boot, /const revealBoard = \(\) => \{ if \(deferBoard\) renderAll\(\); \}/);
  assert.match(boot, /revealBoard,/);
  assert.match(sharedUi, /typeof callbacks\.revealBoard === 'function' && !active && !pendingJoinChoice/);
  // A failed shared init must not strand the visitor on the placeholder.
  assert.match(boot, /catch \(sharedError\)[\s\S]*?if \(deferBoard\) renderAll\(\);/);
  // Local visits keep the synchronous first paint.
  assert.match(app, /if \(options\.deferBoard\) renderSharedRouteLoading\(\);\n\s*else renderAll\(\);/);
});

test('the same persona may fill several slots and each slot keeps its own label', () => {
  // The picker offers an already-fielded persona again and says how many are used.
  assert.doesNotMatch(app, /const alreadySelected = selectedKeys\.has\(persona\.key\)/);
  assert.match(app, /entry\.key === persona\.key && index !== state\.pickerIndex/);
  assert.match(app, /編成済み \$\{inPartyCount\}/);
  assert.doesNotMatch(app, /その人格はすでに編成されています/);
  // Slot identity is the entry object, so duplicate keys stay distinct.
  assert.match(app, /const slot = state\.party\.indexOf\(entry\) \+ 1;/);
  assert.match(app, /const originalIndex = state\.party\.indexOf\(entry\);/);
});

test('share URLs carry one label per slot so duplicate personas stay distinct', () => {
  const readStart = app.indexOf('function readUrlPlayerNames(');
  const readEnd = app.indexOf('function sanitizeParty(', readStart);
  const reader = app.slice(readStart, readEnd);
  assert.ok(readStart >= 0 && readEnd > readStart);
  // Labels are matched by position against the `p` key order, not by persona key.
  assert.match(reader, /function readUrlPlayerNames\(urlKeys\)/);
  assert.match(reader, /item\[0\] === urlKeys\?\.\[index\]/);
  assert.doesNotMatch(reader, /new Map\(/);
  const saveStart = app.indexOf("params.set('p', state.party.map");
  const saveEnd = app.indexOf("params.delete('pl');", saveStart);
  const writer = app.slice(saveStart, saveEnd);
  assert.ok(saveStart >= 0 && saveEnd > saveStart);
  // One entry per slot, including unnamed slots, keeps the positions aligned.
  assert.match(writer, /state\.party\.map\(\(entry, index\) => \[entry\.key, labels\[index\]\]\)/);
  assert.doesNotMatch(writer, /namedEntries/);
});
