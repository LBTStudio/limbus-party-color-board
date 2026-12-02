import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, MAX_PARTY, parsePartySheet } from '../js/core.mjs';
import { escapeHtml } from '../js/security.mjs';
import { forgetKnownSharedSession, readKnownSharedSessions, rememberKnownSharedSession } from '../js/known-shared-sessions.mjs';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const personas = JSON.parse(read('../data/personas.json')).personas;
const migration = read('../supabase/migrations/202610230001_shared_party_sessions.sql');
const forwardMigration = read('../supabase/migrations/202610230002_serialize_shared_session_resource_caps.sql');
const lifecycleMigration = read('../supabase/migrations/20261023152951_shared_session_lifecycle_cleanup.sql');
const personaSnapshotMigration = read('../supabase/migrations/20261023181231_shared_persona_snapshots.sql');
const partyCapacityMigration = read('../supabase/migrations/20261023213614_allow_twenty_personas_per_party.sql');
const playerAssignmentMigration = read('../supabase/migrations/20261023232430_add_party_player_assignments_and_resistances.sql');
const publicViewMigration = read('../supabase/migrations/20261117155808_public_view_open_edit_realtime.sql');
const memberCapacityMigration = read('../supabase/migrations/20261117173728_shared_party_member_capacity.sql');
const displayNameMigration = read('../supabase/migrations/20261117214101_update_my_party_session_display_name.sql');
const contributorMigration = read('../supabase/migrations/20261117222402_track_shared_party_persona_contributors.sql');
const closedSessionAccessMigration = read('../supabase/migrations/20261023201147_restrict_closed_session_status_to_related_users.sql');
const immediateDeleteMigration = read('../supabase/migrations/20261023204722_immediate_delete_manually_ended_sessions_and_owner_display_name.sql');
const memberCountMigration = read('../supabase/migrations/20261023211716_add_member_count_to_workspace_list.sql');
const sessionCreationRateLimitMigration = read('../supabase/migrations/20261023205650_persist_session_creation_rate_limits.sql');
const sessionCreationRateLimitBackfillMigration = read('../supabase/migrations/20261023205738_backfill_existing_session_creation_limits.sql');
const legacyManualArchivePurgeMigration = read('../supabase/migrations/20261023210309_purge_preexisting_manual_archives.sql');
const legacyClosedSessionAccessMigration = read('../supabase/migrations/20261023195900_restrict_closed_session_status_to_related_users.sql');
const design = read('../docs/shared-sessions-design.md');
const seed = read('../supabase/seed-persona-keys.sql');
const client = read('../js/shared-sessions.mjs');
const config = read('../js/supabase-config.mjs');
const sharedUi = read('../js/shared-sessions-ui.mjs');
const app = read('../js/app.mjs');
const html = read('../index.html');
const styles = read('../styles.css');
const testWorkflow = read('../.github/workflows/test.yml');
const updateWorkflow = read('../.github/workflows/update-data.yml');

test('Supabase persona allowlist matches the checked-in persona catalog', () => {
  const generatedKeys = [...seed.matchAll(/^\s*\('([nt]\d+)'\),?$/gm)].map((match) => match[1]);
  const expectedKeys = [...new Set(personas.map((persona) => persona.key))].sort((a, b) => {
    const prefix = a[0].localeCompare(b[0]);
    return prefix || Number(a.slice(1)) - Number(b.slice(1));
  });
  assert.deepEqual(generatedKeys, expectedKeys);
  assert.equal(new Set(generatedKeys).size, generatedKeys.length);
  assert.ok(seed.includes('delete from public.party_persona_keys'));
  assert.ok(seed.includes('where not (persona_key = any (array['));
  assert.match(seed, /commit;/i);
});

test('shared session tables have RLS enabled and browser roles cannot access them directly', () => {
  for (const table of [
    'party_persona_keys',
    'party_sessions',
    'session_members',
    'session_invites',
    'session_access_requests',
    'session_events',
  ]) {
    assert.match(migration, new RegExp('alter table public\\.' + table + ' enable row level security', 'i'));
  }
  assert.match(migration, /revoke all on table/i);
  assert.match(migration, /from public, anon, authenticated/i);
  assert.match(migration, /revoke all on function public\._party_session_snapshot\(uuid\) from public, anon, authenticated/i);
  assert.doesNotMatch(migration, /create policy/i);
  assert.doesNotMatch(migration, /set search_path = pg_catalog, public/i);
  assert.equal((migration.match(/set search_path = pg_catalog$/gm) || []).length, 14);
});

test('SQL migration is syntactically well-formed and applies abuse/resource caps', () => {
  assert.equal((migration.match(/\bas \$\$/g) || []).length, 14, 'every PL/pgSQL function must open a $ body');
  assert.equal((migration.match(/^\$\$;$/gm) || []).length, 14, 'every PL/pgSQL function must close its $ body');
  assert.doesNotMatch(migration, /\bas \$\s*\ndeclare/i, 'single-dollar delimiter typo breaks migration');
  assert.match(migration, /ACTIVE_SESSION_LIMIT/);
  assert.match(migration, /SESSION_STORAGE_LIMIT/);
  assert.match(migration, /ACTIVE_INVITE_LIMIT/);
  assert.match(migration, /PENDING_REQUEST_LIMIT/);
  assert.match(migration, /SESSION_MEMBER_LIMIT/);
  assert.match(migration, /PARTY_EDIT_RATE_LIMIT/);
  assert.match(migration, /interval '30 days'/i);
});

test('session creation, invitations, and access requests have per-user abuse limits', () => {
  assert.match(migration, /SESSION_CREATE_RATE_LIMIT/);
  assert.match(migration, /INVITE_CREATE_RATE_LIMIT/);
  assert.match(migration, /ACCESS_REQUEST_RATE_LIMIT/);
  assert.match(migration, /PARTY_EDIT_RATE_LIMIT/);
  assert.match(migration, /interval '1 hour'/i);
});

test('shared session RPCs enforce owner/member roles and per-session revision checks', () => {
  for (const signature of [
    'create_party_session',
    'create_party_invite',
    'request_party_access',
    'check_my_party_access',
    'poll_party_session',
    'apply_party_edit',
    'list_party_session_admin',
    'decide_party_access_request',
    'set_party_session_member_role',
    'remove_party_session_member',
    'revoke_party_invite',
    'archive_party_session',
  ]) {
    assert.match(migration, new RegExp('function public\\.' + signature + '\\(', 'i'));
  }
  assert.match(migration, /md5\(lower\(p_token\)\)/i);
  assert.match(migration, /p_expected_revision\s*<>\s*v_revision/i);
  assert.match(migration, /unique \(session_id, operation_id\)/i);
  assert.match(migration, /v_role not in \('owner','editor'\)/i);
  assert.match(migration, /OWNER_REQUIRED/i);
  assert.match(migration, /cardinality\(p_party_keys\) > 6/i);
});

test('browser config rejects privileged keys and allows supported public-key formats', () => {
  assert.match(config, /SUPABASE_URL = 'https:\/\/hobntjcrzybqsiobrpsz\.supabase\.co'/);
  const keyMatch = config.match(/SUPABASE_PUBLISHABLE_KEY = '([^']+)'/);
  assert.ok(keyMatch);
  const configuredKey = keyMatch[1];
  const isLegacyAnonKey = (() => {
    try {
      const payload = configuredKey.split('.')[1];
      if (!payload) return false;
      const json = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      return JSON.parse(json).role === 'anon';
    } catch {
      return false;
    }
  })();
  assert.ok(
    configuredKey === 'REPLACE_WITH_SUPABASE_PUBLISHABLE_KEY'
      || configuredKey.startsWith('sb_publishable_')
      || isLegacyAnonKey,
    'Use a publishable key or legacy anon key (or keep the placeholder until setup).',
  );
  assert.doesNotMatch(configuredKey, /sb_secret_|service_role|supabase_admin/i);
  assert.match(client, /!isPrivilegedKey\(SUPABASE_PUBLISHABLE_KEY\)/);
  const supabaseConfig = read('../supabase/config.toml');
  assert.match(supabaseConfig, /\[remotes\.main\]/);
  assert.match(supabaseConfig, /project_id = "hobntjcrzybqsiobrpsz"/);
  assert.match(supabaseConfig, /\[remotes\.main\.auth\]/);
  assert.match(supabaseConfig, /enable_anonymous_sign_ins = true/);
  assert.match(supabaseConfig, /\[remotes\.main\.db\.seed\]/);
  assert.match(supabaseConfig, /sql_paths = \["\.\/seed-persona-keys\.sql"\]/);
});
test('Turnstile token is wired into anonymous signup and documented as a fail-closed prerequisite', () => {
  const setup = read('../docs/shared-sessions-setup.md');
  assert.match(config, /TURNSTILE_SITE_KEY/);
  assert.match(client, /isTurnstileConfigured/);
  assert.match(client, /captchaToken/);
  assert.match(client, /supabase-captcha-reset/);
  assert.match(client, /if \(!isTurnstileConfigured\(\)\)\s*\{[\s\S]*?Turnstile Site key が未設定/);
  assert.match(client, /const captchaRequired = true/);
  assert.match(sharedUi, /turnstile\.render/);
  assert.match(sharedUi, /challenges\.cloudflare\.com\/turnstile/);
  assert.match(setup, /Site key未設定またはtoken未取得なら匿名Authを開始しないfail-closed動作/);
  assert.match(setup, /Supabase側でCAPTCHA protectionを有効にするまではサーバー側の検証は成立しません/);
});

test('public viewers do not poll; editors use Realtime with slow polling fallback', () => {
  assert.match(sharedUi, /document\.hidden/);
  // A member whose only write is a PL name still needs live updates; a visitor who
  // never joined is the only pure reader left.
  assert.match(sharedUi, /function isBoardParticipant\(session\)[\s\S]*?session\.canEditLabels === true/);
  assert.match(sharedUi, /realtimeConnected/);
  assert.match(sharedUi, /startRealtime\(active\)/);
  assert.match(sharedUi, /schedulePoll\(10000\)/);
  assert.match(sharedUi, /busyWindow \? 60000 : 120000/);
  assert.match(sharedUi, /expectedRevision/);
  assert.match(sharedUi, /operationId/);
  assert.match(sharedUi, /reapplyLocal/);
  assert.match(sharedUi, /accessRevoked/);
  assert.match(sharedUi, /session\.pollBusy/);
  assert.match(sharedUi, /未保存の編集、保存処理、または競合があります/);
});
  
test('Realtime subscription closes revision gaps and cancels stale in-flight channels', () => {
  const stopStart = sharedUi.indexOf('function stopRealtime()');
  const start = sharedUi.indexOf('async function startRealtime(session)', stopStart);
  const end = sharedUi.indexOf('function stopPolling()', start);
  const stop = sharedUi.slice(stopStart, start);
  const connect = sharedUi.slice(start, end);
  assert.ok(stopStart >= 0 && start > stopStart && end > start);
  assert.match(sharedUi, /let realtimeAttemptId = 0/);
  assert.match(stop, /realtimeAttemptId \+= 1/);
  assert.match(stop, /active\.realtimeStarting = false/);
  assert.match(connect, /session\.realtimeStarting \|\|/);
  assert.match(connect, /realtimeAttemptId !== attemptId/);
  assert.match(connect, /void pollSession\(\)/);
  assert.match(connect, /schedulePoll\(15000\)/);
  assert.match(connect, /await getApi\(\)\.removeChannel\(pendingChannel\)/);
});
  
test('snapshot polling queues overlapping revisions and ignores a save echo until the write resolves', () => {
  const connectStart = sharedUi.indexOf('async function startRealtime(session)');
  const connectEnd = sharedUi.indexOf('function stopPolling()', connectStart);
  const pollStart = sharedUi.indexOf('async function pollSession()');
  const pollEnd = sharedUi.indexOf('function applySnapshot(', pollStart);
  const saveStart = sharedUi.indexOf('async function sendSave(session, operation)');
  const saveEnd = sharedUi.indexOf('async function retrySave()', saveStart);
  const connect = sharedUi.slice(connectStart, connectEnd);
  const poll = sharedUi.slice(pollStart, pollEnd);
  const save = sharedUi.slice(saveStart, saveEnd);
  assert.match(connect, /if \(session\.saveBusy\) return/);
  assert.match(connect, /if \(session\.saveBusy\) session\.pollQueued = true/);
  assert.match(poll, /if \(session\.saveBusy \|\| session\.pollBusy\)/);
  assert.match(poll, /session\.pollQueued = true/);
  assert.match(poll, /const queued = finishPoll\(\)/);
  assert.match(save, /if \(session\.pollQueued && !session\.accessRevoked/);
});



test('pending-request cap is checked before the request is inserted', () => {
  const start = migration.indexOf('create or replace function public.request_party_access');
  const end = migration.indexOf('create or replace function public.check_my_party_access');
  const request = migration.slice(start, end);
  assert.ok(request.indexOf('PENDING_REQUEST_LIMIT') < request.indexOf('insert into public.session_access_requests'));
});

test('edit role is rechecked after the session row lock', () => {
  const start = migration.indexOf('create or replace function public.apply_party_edit');
  const end = migration.indexOf('create or replace function public.list_party_session_admin');
  const applyEdit = migration.slice(start, end);
  const lockIndex = applyEdit.indexOf('for update');
  const roleIndex = applyEdit.indexOf('select m.role into v_role');
  assert.ok(lockIndex > -1 && roleIndex > lockIndex);
  assert.match(applyEdit, /EDITOR_REQUIRED/);
});

test('public share route offers edit participation or viewing and retires old invite routes', () => {
  const start = sharedUi.indexOf('async function initializeRoute(route)');
  const end = sharedUi.indexOf('async function chooseSharedAccess(mode)', start);
  const route = sharedUi.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(route, /const snapshot = await getApi\(\)\.readPublicSession\(sessionId(?:, \{ force: true \})?\)/);
  assert.match(route, /\['owner', 'editor'\]\.includes\(snapshot\.role\)[\s\S]*?await activateSession\(sessionId, snapshot\)/);
  assert.match(route, /pendingJoinChoice = snapshot/);
  assert.doesNotMatch(route, /await activateSession\(sessionId\);/);
  assert.match(route, /if \(token \|\| requestedSessionId\)[\s\S]*?招待制は廃止されました/);
  assert.doesNotMatch(route, /requestAccess|checkAccess|scheduleAccessCheck/);
  assert.match(sharedUi, /async function enterEditMode\(\)[\s\S]*?joinPublicSession/);
  assert.match(sharedUi, /function schedulePoll\(delay = null\)[\s\S]*?!isBoardParticipant\(active\)/);
});

test('session switching preserves the personal snapshot and ignores stale admin responses', () => {
  assert.match(sharedUi, /if \(!active && !personalPartySnapshot\)/);
  assert.match(sharedUi, /if \(active !== session \|\| session\.role !== 'owner'\) return;/);
});

test('docs describe the implemented shared-session feature and deployment blockers', () => {
  const readme = read('../README.md');
  const design = read('../docs/shared-sessions-design.md');
  const failureModes = read('../docs/shared-sessions-failure-modes.md');
  const setup = read('../docs/shared-sessions-setup.md');
  assert.doesNotMatch(readme, /複数人の編集は同期されません/);
  assert.doesNotMatch(design, /共有セッションは未実装/);
  assert.doesNotMatch(failureModes, /共有セッション機能がまだない/);
  assert.match(readme, /初回取得後は自動ポーリングやRealtime接続を行わず/);
  assert.match(readme, /招待・承認なしで編集参加/);
  assert.match(setup, /MIGRATIONS_FAILED/);
  assert.match(setup, /202610260002_reject_anonymous_vault_access/);
  assert.match(setup, /20261026001049_drop_stale_lbt_vault_policies/);
});

test('per-session resource caps are protected by parent-row locks', () => {
  const inviteStart = migration.indexOf('create or replace function public.create_party_invite');
  const inviteEnd = migration.indexOf('create or replace function public.revoke_party_invite');
  const createInvite = migration.slice(inviteStart, inviteEnd);
  assert.ok(createInvite.indexOf('for update') >= 0);
  assert.ok(createInvite.indexOf('for update') < createInvite.indexOf('ACTIVE_INVITE_LIMIT'));

  const requestStart = migration.indexOf('create or replace function public.request_party_access');
  const requestEnd = migration.indexOf('create or replace function public.check_my_party_access');
  const requestAccess = migration.slice(requestStart, requestEnd);
  assert.ok(requestAccess.indexOf('for update') >= 0);
  assert.ok(requestAccess.indexOf('for update') < requestAccess.indexOf('PENDING_REQUEST_LIMIT'));
  assert.ok(requestAccess.indexOf('for update') < requestAccess.indexOf('insert into public.session_access_requests'));

  const decideStart = migration.indexOf('create or replace function public.decide_party_access_request');
  const decideEnd = migration.indexOf('create or replace function public.set_party_session_member_role');
  const decide = migration.slice(decideStart, decideEnd);
  const sessionLock = decide.indexOf('for update');
  const requestLock = decide.indexOf('for update', sessionLock + 1);
  assert.ok(sessionLock >= 0 && requestLock > sessionLock);
  assert.ok(requestLock < decide.indexOf('SESSION_MEMBER_LIMIT'));
});


test('forward migration updates already-deployed resource-cap RPCs and serializes limits', () => {
  assert.match(forwardMigration, /create index if not exists session_access_requests_decided_by_idx/i);
  assert.equal((forwardMigration.match(/\bas \$\$/g) || []).length, 5);
  assert.equal((forwardMigration.match(/^\$\$;$/gm) || []).length, 5);

  const names = [
    'create_party_session',
    'create_party_invite',
    'request_party_access',
    'apply_party_edit',
    'decide_party_access_request',
  ];
  for (const name of names) {
    assert.match(forwardMigration, new RegExp('create or replace function public\\.' + name + '\\(', 'i'));
  }

  const functionBody = (name) => {
    const start = forwardMigration.indexOf('create or replace function public.' + name);
    assert.ok(start >= 0, name + ' exists in the forward migration');
    const next = forwardMigration.indexOf('create or replace function public.', start + 1);
    return forwardMigration.slice(start, next < 0 ? undefined : next);
  };

  const rateLimits = [
    ['create_party_session', 'SESSION_CREATE_RATE_LIMIT'],
    ['create_party_invite', 'INVITE_CREATE_RATE_LIMIT'],
    ['request_party_access', 'ACCESS_REQUEST_RATE_LIMIT'],
    ['apply_party_edit', 'PARTY_EDIT_RATE_LIMIT'],
  ];
  for (const [name, limit] of rateLimits) {
    const body = functionBody(name);
    const advisoryLock = body.indexOf('pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0))');
    const limitCheck = body.indexOf(limit);
    assert.ok(advisoryLock >= 0 && limitCheck > advisoryLock, name + ' locks before checking per-user rate limits');
  }

  const invite = functionBody('create_party_invite');
  assert.ok(invite.indexOf('for update') >= 0);
  assert.ok(invite.indexOf('for update') < invite.indexOf('ACTIVE_INVITE_LIMIT'));

  const request = functionBody('request_party_access');
  assert.ok(request.indexOf('for update') >= 0);
  assert.ok(request.indexOf('for update') < request.indexOf('PENDING_REQUEST_LIMIT'));
  assert.ok(request.indexOf('for update') < request.indexOf('insert into public.session_access_requests'));

  const decide = functionBody('decide_party_access_request');
  const firstRowLock = decide.indexOf('for update');
  const secondRowLock = decide.indexOf('for update', firstRowLock + 1);
  assert.ok(firstRowLock >= 0 && secondRowLock > firstRowLock);
  assert.ok(secondRowLock < decide.indexOf('SESSION_MEMBER_LIMIT'));
});


test('closed-session status is only disclosed to a user related to that session', () => {
  const start = closedSessionAccessMigration.indexOf('create or replace function public.check_my_party_access');
  const end = closedSessionAccessMigration.indexOf('revoke all on function public.check_my_party_access', start);
  const fn = closedSessionAccessMigration.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(fn, /s\.archived_at is not null/);
  assert.match(fn, /s\.owner_user_id=v_user_id/);
  assert.match(fn, /public\.session_members m[\s\S]*?m\.session_id=s\.id and m\.user_id=v_user_id/);
  assert.match(fn, /public\.session_access_requests r[\s\S]*?r\.session_id=s\.id and r\.user_id=v_user_id/);
  const closedStatus = fn.indexOf("return jsonb_build_object('status','closed'");
  assert.ok(closedStatus > fn.indexOf('s.archived_at is not null'));
  assert.ok(closedStatus > fn.indexOf('s.owner_user_id=v_user_id'));
  assert.ok(closedStatus > fn.indexOf('r.session_id=s.id and r.user_id=v_user_id'));
  assert.match(fn, /security definer/i);
  assert.match(fn, /set search_path = pg_catalog/i);
  assert.match(closedSessionAccessMigration, /revoke all on function public\.check_my_party_access\(uuid\) from public, anon/i);
  assert.match(closedSessionAccessMigration, /grant execute on function public\.check_my_party_access\(uuid\) to authenticated/i);
});

test('workspace list shows owner attribution and current members out of the existing 20-person cap', () => {
  const start = memberCountMigration.indexOf('create or replace function public.list_my_party_sessions()');
  const end = memberCountMigration.indexOf('revoke all on function public.list_my_party_sessions()', start);
  const fn = memberCountMigration.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(fn, /'owner_display_name', coalesce\(owner_member\.display_name, '編成主'\)/);
  assert.match(fn, /'member_count', \(select count\(\*\)::integer from public\.session_members/);
  assert.match(fn, /join public\.session_members m on m\.session_id = s\.id and m\.user_id = v_user_id/);
  assert.match(fn, /where s\.archived_at is null/);
  assert.match(memberCountMigration, /revoke all on function public\.list_my_party_sessions\(\) from public, anon/i);
  assert.match(memberCountMigration, /grant execute on function public\.list_my_party_sessions\(\) to authenticated/i);
  assert.match(sharedUi, /memberCount \+ '\/' \+ memberLimit \+ '名'/);
  assert.match(sharedUi, /編集参加者（' \+ members\.length \+ '\/' \+ memberLimit \+ '名）/);
  assert.match(html, /ルームマスターを含め6名で開始/);
  assert.match(forwardMigration, /count\(\*\)[\s\S]*?>= 20 then/);
  assert.match(forwardMigration, /for update/);
});

test('shared session lifecycle clearly separates browser-local and cloud data', () => {
  const html = read('../index.html');
  assert.match(html, /編成の共有・共同編集/);
  assert.match(html, /shared-title-short">共有編成/);
  assert.match(html, /認証や参加申請なしで編成を閲覧できます/);
  assert.match(html, /編集に参加すると、同じ編成を複数人で直接編集/);
  assert.match(html, /Realtime通知/);
  assert.match(html, /この端末の個人編成/);
  assert.match(html, /PERSONAL · THIS BROWSER/);
  assert.match(html, /SHARED · CLOUD DATABASE/);
  assert.match(html, /30日間/);
  assert.match(html, /さらに7日後に関連データを削除/);
  assert.match(html, /発行者が手動終了した場合は即時削除/);
  assert.match(html, /この端末で閉じる/);
  assert.match(html, /共有スペースを終了/);
  assert.match(sharedUi, /last_activity_at/);
  assert.match(sharedUi, /共有編成・参加者・招待・申請・編集履歴を即時削除/);
  assert.match(sharedUi, /共有データと関連記録を即時削除/);
});

test('creating a workspace validates the title and the owner display name separately', () => {
  const start = sharedUi.indexOf('async function createSession()');
  const end = sharedUi.indexOf('function sessionSwitchError()', start);
  const create = sharedUi.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(create, /const title = String\(\$\('#shared-session-title'\)\.value \|\| ''\)\.trim\(\)\.slice\(0, 80\)/);
  assert.match(create, /const ownerDisplayName = String\(\$\('#shared-display-name'\)\.value \|\| ''\)\.trim\(\)\.slice\(0, 40\)/);
  const titleValidation = create.indexOf("共同編集スペース名を入力してください。");
  const displayValidation = create.indexOf("自分の表示名を入力してください。");
  const rpc = create.indexOf("getApi().createSession(title, ownerDisplayName)");
  assert.ok(titleValidation >= 0 && displayValidation > titleValidation);
  assert.ok(rpc > displayValidation, 'the server call must happen only after both independent fields are validated');
  assert.match(create, /rememberDisplayName\(ownerDisplayName\)/);
});

test('shared-session admin actions are bound to their captured session and block navigation while pending', () => {
  assert.match(sharedUi, /if \(active\.controlBusy\)[\s\S]*?共有設定・参加者管理の処理中です。完了してから切り替えてください。/);
  assert.match(sharedUi, /function leaveSession\(\)[\s\S]*?active\.controlBusy[\s\S]*?共有設定・参加者管理の処理中です。完了してから共有セッションを閉じてください。/);
  assert.match(sharedUi, /async function updatePublicAccess\(\)[\s\S]*?const session = active;[\s\S]*?setPublicAccess\(session\.sessionId/);
  assert.match(sharedUi, /async function updatePublicAccess\(\)[\s\S]*?session\.controlBusy = true;\s*render\(\);/);
  assert.match(sharedUi, /session\.controlBusy = true;\s*render\(\);\s*\/\/ Keep the requested values visible while the controls are locked\.[\s\S]*?\.checked = viewEnabled;[\s\S]*?\.checked = editEnabled;/);
  assert.match(sharedUi, /async function removeMember\(userId\)[\s\S]*?const session = active;[\s\S]*?removeMember\(session\.sessionId, userId\)/);
  assert.match(sharedUi, /async function removeMember\(userId\)[\s\S]*?session\.controlBusy = true;\s*render\(\);/);
  assert.match(sharedUi, /async function archiveActive\(\)[\s\S]*?const session = active;[\s\S]*?if \(active === session\)[\s\S]*?leaveSession\(\)/);
  assert.match(sharedUi, /async function archiveActive\(\)[\s\S]*?session\.controlBusy = true;\s*render\(\);/);
  assert.match(sharedUi, /async function enterEditMode\(\)[\s\S]*?const session = active;[\s\S]*?joinPublicSession\(session\.sessionId/);
  assert.match(sharedUi, /async function enterEditMode\(\)[\s\S]*?session\.controlBusy = true;\s*render\(\);/);
  assert.match(sharedUi, /adminItem\(label, description, controls = \[\][\s\S]*?active\?\.controlBusy/);
});


test('shared editors can finish editing and return to a persistent view-only mode without leaving the session', () => {
  assert.ok(sharedUi.includes("const VIEW_ONLY_STORAGE_PREFIX = 'lbt_party_view_only:';"));
  assert.match(sharedUi, /function isViewOnlyPreference\(sessionId\)[\s\S]*?localStorage\.getItem\(VIEW_ONLY_STORAGE_PREFIX \+ sessionId\)/);
  assert.match(sharedUi, /function setViewOnlyPreference\(sessionId, viewOnly\)[\s\S]*?localStorage\.setItem\(key, '1'\)[\s\S]*?localStorage\.removeItem\(key\)/);
  assert.match(sharedUi, /function canEdit\(\)[\s\S]*?!active\.viewOnly[\s\S]*?\['owner', 'editor'\]\.includes\(active\.role\)/);
  assert.match(sharedUi, /viewOnly: \['owner', 'editor'\]\.includes\(snapshot\.role\)[\s\S]*?isViewOnlyPreference/);

  const finishStart = sharedUi.indexOf('function finishEditMode()');
  const finishEnd = sharedUi.indexOf('function resumeEditMode()', finishStart);
  const finish = sharedUi.slice(finishStart, finishEnd);
  assert.ok(finishStart >= 0 && finishEnd > finishStart);
  assert.match(finish, /sessionSwitchError\(\)/);
  assert.match(finish, /setViewOnlyPreference\(session\.sessionId, true\)/);
  assert.match(finish, /session\.viewOnly = true/);
  assert.match(finish, /編集参加枠と権限は維持されます/);
  assert.match(finish, /stopPolling\(\)[\s\S]*?stopRealtime\(\)[\s\S]*?bridge\.renderAll\(\)/);

  const resumeStart = sharedUi.indexOf('function resumeEditMode()');
  const resumeEnd = sharedUi.indexOf('async function refreshActiveSnapshot()', resumeStart);
  const resume = sharedUi.slice(resumeStart, resumeEnd);
  assert.ok(resumeStart >= 0 && resumeEnd > resumeStart);
  assert.match(resume, /setViewOnlyPreference\(session\.sessionId, false\)/);
  assert.match(resume, /session\.viewOnly = false/);
  assert.match(resume, /void pollSession\(\)[\s\S]*?void startRealtime\(session\)/);

  assert.match(sharedUi, /async function startRealtime\(session\)[\s\S]*?!isBoardParticipant\(session\)/);
  assert.match(sharedUi, /function isBoardParticipant\(session\)[\s\S]*?!session\.viewOnly/);
  assert.match(sharedUi, /async function pollSession\(\)[\s\S]*?session\.viewOnly/);
  assert.match(sharedUi, /async function refreshActiveSnapshot\(\)[\s\S]*?!isBoardParticipant\(session\)/);
  assert.match(html, /id="shared-finish-edit"[^>]*hidden>編集を終了して閲覧に戻る/);
  assert.match(sharedUi, /\$\('#shared-finish-edit'\)\.addEventListener\('click', \(\) => finishEditMode\(\)\)/);
  assert.match(sharedUi, /const owner = active\.role === 'owner' && !active\.viewOnly/);
  assert.match(sharedUi, /\$\('#shared-join-edit'\)\.addEventListener\('click', \(\) => \{[\s\S]*?if \(active\?\.viewOnly\) resumeEditMode\(\);[\s\S]*?else void enterEditMode\(\);/);
});
test('workspace creation prevents duplicate requests while CAPTCHA or RPC work is pending', () => {
  assert.match(sharedUi, /let createBusy = false/);
  assert.match(sharedUi, /async function createSession\(\)[\s\S]*?if \(createBusy\) return/);
  assert.match(sharedUi, /createBusy = true;[\s\S]*?await initializeTurnstile\(\)/);
  assert.match(sharedUi, /finally \{\s*createBusy = false;\s*render\(\);\s*\}/);
  assert.match(sharedUi, /\$\('#shared-create'\)\.disabled = !configured \|\| createBusy/);
});

test('workspace creation is blocked before the create RPC when the current shared session has unsettled edits', () => {
  assert.match(sharedUi, /function sessionSwitchError\(\)/);
  const createStart = sharedUi.indexOf('async function createSession()');
  const createEnd = sharedUi.indexOf('function sessionSwitchError()', createStart);
  const createBody = sharedUi.slice(createStart, createEnd);
  assert.ok(createStart >= 0 && createEnd > createStart);
  assert.match(createBody, /const switchError = sessionSwitchError\(\)/);
  assert.ok(
    createBody.indexOf('sessionSwitchError()') < createBody.indexOf('getApi().createSession'),
    'reject before creating a server-side workspace that cannot be opened',
  );
  const activateStart = sharedUi.indexOf('async function activateSession(');
  const activateBody = sharedUi.slice(activateStart, activateStart + 500);
  assert.match(activateBody, /const switchError = sessionSwitchError\(\)/);
});

test('tracked migration files include all production versions and backfill pre-existing sessions', () => {
  const newClosed = /create or replace function public\.check_my_party_access\(p_session_id uuid\)/i;
  assert.match(legacyClosedSessionAccessMigration, newClosed);
  assert.match(closedSessionAccessMigration, newClosed);
  assert.match(legacyClosedSessionAccessMigration, /revoke all on function public\.check_my_party_access\(uuid\) from public, anon/i);
  assert.match(legacyClosedSessionAccessMigration, /grant execute on function public\.check_my_party_access\(uuid\) to authenticated/i);
  assert.match(sessionCreationRateLimitBackfillMigration, /insert into public\.party_session_creation_log\(owner_user_id, created_at\)/i);
  assert.match(sessionCreationRateLimitBackfillMigration, /from public\.party_sessions s/i);
  assert.match(sessionCreationRateLimitBackfillMigration, /s\.created_at > now\(\) - interval '30 days'/i);
});

test('session creation rate limits survive immediate deletion of the workspace row', () => {
  assert.match(sessionCreationRateLimitMigration, /create table if not exists public\.party_session_creation_log/i);
  assert.match(sessionCreationRateLimitMigration, /owner_user_id uuid not null/i);
  assert.match(sessionCreationRateLimitMigration, /alter table public\.party_session_creation_log enable row level security/i);
  assert.match(sessionCreationRateLimitMigration, /revoke all on table public\.party_session_creation_log from public, anon, authenticated/i);
  const start = sessionCreationRateLimitMigration.indexOf('create or replace function public.create_party_session');
  const end = sessionCreationRateLimitMigration.indexOf('revoke all on function public.create_party_session', start);
  const fn = sessionCreationRateLimitMigration.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(fn, /pg_advisory_xact_lock/);
  assert.match(fn, /party_session_creation_log l[\s\S]*?l\.created_at > now\(\) - interval '1 hour'\) >= 10/);
  assert.match(fn, /party_session_creation_log l[\s\S]*?l\.created_at > now\(\) - interval '30 days'\) >= 50/);
  assert.match(fn, /insert into public\.party_session_creation_log\(owner_user_id\)/);
  assert.match(fn, /party_sessions s[\s\S]*?s\.archived_at is null\) >= 20/);
  assert.ok(
    fn.indexOf('insert into public.party_session_creation_log') < fn.indexOf('insert into public.party_sessions'),
    'record creation limits independently of the session row that may later be deleted',
  );
});

test('rollout purges only previously archived sessions too recent to be inactivity-archived', () => {
  assert.match(legacyManualArchivePurgeMigration, /delete from public\.party_sessions/i);
  assert.match(legacyManualArchivePurgeMigration, /archived_at is not null/i);
  assert.match(legacyManualArchivePurgeMigration, /created_at > now\(\) - interval '30 days'/i);
  assert.doesNotMatch(legacyManualArchivePurgeMigration, /delete from public\.party_session_creation_log/i,
    'creation-rate-limit records must survive deleted session rows');
  assert.match(lifecycleMigration, /last_activity_at < now\(\) - interval '30 days'/i,
    'automatic idle archival still requires 30 days of inactivity');
});

test('manual workspace ending deletes data immediately while idle cleanup keeps its seven-day grace period', () => {
  assert.match(immediateDeleteMigration, /create or replace function public\.archive_party_session\(p_session_id uuid\)/i);
  assert.match(immediateDeleteMigration, /delete from public\.party_sessions[\s\S]*?owner_user_id=v_user_id/i);
  assert.match(immediateDeleteMigration, /deleted_immediately',true/);
  assert.match(immediateDeleteMigration, /revoke all on function public\.archive_party_session\(uuid\) from public, anon/i);
  assert.match(immediateDeleteMigration, /grant execute on function public\.archive_party_session\(uuid\) to authenticated/i);
  for (const table of ['session_members', 'session_invites', 'session_access_requests', 'session_events']) {
    assert.ok(migration.includes(table), 'child table is part of the shared-session schema');
  }
  assert.match(migration, /references public\.party_sessions\(id\) on delete cascade/i);
  assert.match(lifecycleMigration, /archived_at < now\(\) - interval '7 days'/i,
    'the delayed purge remains only for automatically archived idle sessions');
});

test('member capacity supports 16 within the 20-person cap and workspace lists show the creator display name', () => {
  assert.match(migration, /SESSION_MEMBER_LIMIT/);
  assert.match(migration, /session_members m where m\.session_id=v_request\.session_id\) >= 20/);
  const start = immediateDeleteMigration.indexOf('create or replace function public.list_my_party_sessions()');
  const end = immediateDeleteMigration.indexOf('revoke all on function public.list_my_party_sessions()', start);
  const listFunction = immediateDeleteMigration.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(listFunction, /owner_display_name/);
  assert.match(listFunction, /owner_member\.display_name/);
  assert.match(listFunction, /owner_member\.user_id = s\.owner_user_id/);
  assert.match(sharedUi, /'発行者: ' \+ \(item\.owner_display_name \|\| '編成主'\)/);
  assert.match(sharedUi, /'発行者: ' \+ active\.ownerDisplayName/);
  assert.match(design, /閲覧中の定期通信も行わない/);
  assert.match(design, /60,000 bytes/);
  assert.match(design, /2,000,000\/月/);
});

test('shared links only expose the room-specific view-and-edit link', () => {
  assert.doesNotMatch(html, /shared-tool-url|shared-copy-tool-url|ツールURL/);
  assert.match(html, /id="shared-copy-session-link">閲覧・編集リンクをコピー/);
  assert.match(html, /既に表示された情報やブラウザ内の60秒キャッシュは回収できません/);
  assert.match(html, /id="shared-join-edit"[^>]*>編集に参加/);
  assert.doesNotMatch(html, /id="shared-create-invite"|id="shared-copy-invite"|id="shared-access-waiting"/);
  assert.match(sharedUi, /function publicToolUrl\(\) \{\s*return location\.origin \+ location\.pathname;/);
  assert.match(sharedUi, /publicToolUrl\(\) \+ '#session='/);
  assert.match(sharedUi, /navigator\.clipboard\.writeText\(value\)/);
  assert.match(sharedUi, /document\.execCommand\('copy'\)/);
  assert.doesNotMatch(sharedUi, /shared-tool-url|shared-copy-tool-url|copyToolUrl/);
  assert.doesNotMatch(sharedUi, /addEventListener\('click', \(\) => issueInvite\(\)\)/);
});

test('workspace archival is rejected before the RPC when local changes have not settled', () => {
  const start = sharedUi.indexOf('async function archiveActive()');
  const end = sharedUi.indexOf('\nfunction leaveSession()', start);
  const archive = sharedUi.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(archive, /const switchError = sessionSwitchError\(\)/);
  assert.ok(
    archive.indexOf('sessionSwitchError()') < archive.indexOf('window.confirm('),
    'validate edits before asking for archival confirmation',
  );
  assert.ok(
    archive.indexOf('sessionSwitchError()') < archive.indexOf('getApi().archiveSession'),
    'never archive first and only afterwards ask whether to discard local edits',
  );
  assert.match(archive, /未解決の編集がある間は共同編集スペースを終了できません/);
});

test('workspace name and edit-join display name are independent fields', () => {
  assert.match(html, /共有スペース名<input class="input" id="shared-session-title" maxlength="80"/);
  assert.match(html, /編集参加時の表示名<input class="input" id="shared-display-name" maxlength="40" autocomplete="nickname"/);
  assert.match(html, /表示名は編集参加者一覧に表示されます。閲覧のみの場合は入力不要です/);
  assert.match(sharedUi, /getApi\(\)\.createSession\(title, ownerDisplayName\)/);
  assert.match(sharedUi, /const ownerDisplayName = String\(\$\('#shared-display-name'\)\.value \|\| ''\)/);
  assert.match(sharedUi, /localStorage\.getItem\('lbt_party_shared_display_name'\)/);
  assert.match(sharedUi, /async function enterEditMode\(\)[\s\S]*?joinPublicSession/);
  assert.match(sharedUi, /const displayNameInput = \$\('#shared-display-name'\);[\s\S]*?displayNameInput\.addEventListener\('input'/);
  assert.match(sharedUi, /displayNameInput\.addEventListener\('change'/);
  assert.match(styles, /\.shared-fields \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
});

test('lifecycle migration tracks live usage and schedules idle cleanup safely', () => {
  assert.match(lifecycleMigration, /add column if not exists last_activity_at/i);
  assert.match(lifecycleMigration, /last_activity_at < now\(\) - interval '5 minutes'/i);
  assert.match(lifecycleMigration, /last_activity_at < now\(\) - interval '30 days'/i);
  assert.match(lifecycleMigration, /archived_at < now\(\) - interval '7 days'/i);
  assert.match(lifecycleMigration, /create extension if not exists pg_cron/i);
  assert.match(lifecycleMigration, /cleanup-idle-party-sessions/);
  assert.match(lifecycleMigration, /revoke all on function public\.cleanup_idle_party_sessions\(\) from public, anon, authenticated/i);
  assert.match(lifecycleMigration, /'last_activity_at',s\.last_activity_at/i);
});


 
test('untrusted persona fields are escaped before template-based HTML insertion', () => {
  const payload = '</dd><img src=x onerror="alert(1)">';
  assert.equal(
    escapeHtml(payload),
    '&lt;/dd&gt;&lt;img src=x onerror=&quot;alert(1)&quot;&gt;',
  );
  assert.ok(app.includes('<dd>${escapeHtml(persona.speed || \'—\')}</dd>'));
  assert.ok(app.includes('<dd>${escapeHtml(persona.resSlash || \'—\')}</dd>'));
  assert.ok(app.includes('<dd>${escapeHtml(persona.resPierce || \'—\')}</dd>'));
  assert.ok(app.includes('<dd>${escapeHtml(persona.resBlunt || \'—\')}</dd>'));
  assert.equal((app.match(/escapeHtml\(personaNumberLabel\(persona\)\)/g) || []).length, 2);
});

test('CSV/TSV import rejects excessive length and row counts before resolving personas', () => {
  assert.equal(MAX_IMPORT_CHARS, 20_000);
  assert.equal(MAX_IMPORT_ROWS, 200);
  const tooLong = parsePartySheet('x'.repeat(MAX_IMPORT_CHARS + 1), personas);
  assert.match(tooLong.errors.join(' '), /長すぎます/);

  const tooManyRows = parsePartySheet(Array(MAX_IMPORT_ROWS + 1).fill('人格番号').join(String.fromCharCode(10)), personas);
  assert.match(tooManyRows.errors.join(' '), /行数が多すぎます/);
});

test('CSP disallows inline script execution and limits resource origins', () => {
  const match = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(match, 'a CSP meta policy must be present');
  const policy = match[1];
  assert.ok(policy.includes("script-src 'self' https://esm.sh https://challenges.cloudflare.com"));
  const scriptSource = policy.split(';').find((directive) => directive.trim().startsWith('script-src'));
  assert.ok(scriptSource);
  assert.ok(!scriptSource.includes('unsafe-inline'));
  assert.ok(policy.includes("object-src 'none'"));
  assert.ok(policy.includes('connect-src'));
  assert.ok(policy.includes('hobntjcrzybqsiobrpsz.supabase.co'));
});

test('public read routes do not load Turnstile; edit and create actions load it lazily', () => {
  const initPosition = sharedUi.indexOf('const initialRoute = captureInitialRoute();');
  const routePosition = sharedUi.indexOf('await initializeRoute(initialRoute)', initPosition);
  assert.ok(initPosition >= 0 && routePosition > initPosition);
  assert.ok(!sharedUi.slice(initPosition, routePosition).includes('initializeTurnstile'));
  const captureStart = sharedUi.indexOf('function captureInitialRoute()');
  const routeStart = sharedUi.indexOf('async function initializeRoute(route)', captureStart);
  assert.ok(captureStart >= 0 && routeStart > captureStart);
  assert.ok(sharedUi.slice(captureStart, routeStart).includes("if (route.token) setRoute('');"));
  assert.match(sharedUi, /async function enterEditMode\(\)[\s\S]*?await initializeTurnstile\(\)/);
  assert.match(sharedUi, /async function createSession\(\)[\s\S]*?await initializeTurnstile\(\)/);
});

test('browser Supabase SDK dependency uses an exact version instead of a floating major tag', () => {
  assert.ok(client.includes('@supabase/supabase-js@2.118.0?target=es2022'));
  assert.ok(!client.includes('@supabase/supabase-js@2?target=es2022'));
});

test('GitHub Actions dependencies are pinned and upstream data updates require review', () => {
  for (const workflow of [testWorkflow, updateWorkflow]) {
    for (const line of workflow.split(String.fromCharCode(10)).filter((value) => value.includes('uses: actions/checkout@') || value.includes('uses: actions/setup-node@'))) {
      const reference = line.trim().split('@')[1].split(' ')[0];
      assert.match(reference, /^[0-9a-f]{40}$/);
    }
  }
  assert.ok(updateWorkflow.includes('pull-requests: write'));
  assert.ok(updateWorkflow.includes('gh pr create'));
  assert.ok(updateWorkflow.includes('git add data/personas.json supabase/seed-persona-keys.sql'));
  assert.ok(!updateWorkflow.includes('git push origin main'));
  assert.ok(updateWorkflow.includes('git push --force origin "HEAD:${BRANCH_NAME}"'));
});


test('main board groups roster maintenance actions and gives sharing a clear persistent entry', () => {
  const toolbarStart = html.indexOf('<section class="panel controls"');
  const resourcesStart = html.indexOf('<section class="panel resource-section"');
  const matrixStart = html.indexOf('<section class="panel matrix-panel"');
  const personaStart = html.indexOf('<section class="panel party-panel"');
  const sharingStart = html.indexOf('<section class="panel shared-panel" id="shared-panel"');
  assert.ok(toolbarStart >= 0 && resourcesStart > toolbarStart);
  assert.ok(matrixStart > resourcesStart && personaStart > matrixStart);
  assert.ok(sharingStart > personaStart, 'sharing controls should not displace the primary lineup workflow');
  assert.ok(html.includes('<details class="toolbar-more">'));
  assert.ok(html.includes('<summary>編成管理</summary>'));
  assert.ok(html.includes('id="import-tsv"'));
  assert.ok(html.includes('id="reset-party"'));
  assert.doesNotMatch(html, /その他の操作|共同編集・同期へ|href="#shared-panel"/);
  assert.ok(html.includes('<details class="shared-info">'));
  assert.ok(html.includes('id="shared-panel-toggle"'));
  assert.ok(html.includes('id="shared-panel-content"'));
  assert.ok(html.includes('class="shared-toggle-label-full">共有・共同編集を開く'));
  assert.ok(html.includes('class="shared-toggle-label-compact">共有スペース'));
  assert.ok(sharedUi.includes("if (compactLabel) compactLabel.textContent = sharedPanelOpen ? '閉じる' : '共有スペース'"));
  assert.ok(styles.includes('.shared-panel:not(.is-open) .shared-panel-content'));
  assert.ok(styles.includes('position: fixed;'));
  assert.ok(styles.includes('.shared-panel,\n  .card-actions'));
  assert.ok(styles.includes('.shared-panel:not(.is-open) .shared-panel-toggle {'));
  assert.ok(styles.includes('background: linear-gradient(135deg, #e6cc77, #c49e46);'));
  assert.ok(!sharedUi.includes('a[href="#shared-panel"]'));
  assert.ok(sharedUi.includes('setSharedPanelOpen(true)'));
  assert.ok(sharedUi.includes('else if (nextOpen && !active) void refreshSessions()'));
  assert.match(sharedUi, /\$\('#shared-join-edit'\)\.addEventListener\('click', \(\) => \{[\s\S]*?if \(active\?\.viewOnly\) resumeEditMode\(\);[\s\S]*?else void enterEditMode\(\);/);
  assert.ok(sharedUi.includes("$('#shared-refresh-snapshot').addEventListener('click', () => refreshActiveSnapshot())"));
  assert.ok(sharedUi.includes("$('#shared-public-edit-enabled').addEventListener('change', () => updatePublicAccess())"));
  assert.ok(sharedUi.includes("$('#shared-copy-session-link').addEventListener('click', () => copySessionLink())"));
});


test('numbered persona skill color strip explains index mapping without enlarging the bar', () => {
  assert.match(html, /色帯の上にある数字0〜4は、左からS0→S4/);
  assert.match(app, /const stripLabels = persona\.slots\.map\(\(skillSlot, index\)/);
  assert.match(app, /class="color-strip-indexes" aria-hidden="true">\$\{stripLabels\}/);
  assert.match(app, /class="color-strip" role="img" aria-label="色帯上の数字0〜4は、左からS0〜S4/);
  assert.match(styles, /\.color-strip-indexes \{[\s\S]*?display: flex;[\s\S]*?\.color-strip \{\s*display: flex;\s*height: 4px;/);
  assert.match(styles, /\.color-strip-wrap \{\s*margin: -3px 0 1px;[\s\S]*?\.color-strip \{\s*display: flex;\s*height: 4px;[\s\S]*?margin: 0;/);
  assert.doesNotMatch(app, /color-strip-slot/);
  assert.doesNotMatch(styles, /color-strip-slot/);
});
test('mobile refinement keeps the collapsed shared-session dock compact and respects phone safe areas', () => {
  assert.match(styles, /\.shared-panel:not\(\.is-open\) \{[\s\S]*?width: fit-content;/);
  assert.match(styles, /max-height: min\(70dvh, 620px\)/);
  assert.match(styles, /env\(safe-area-inset-bottom, 0px\)/);
  assert.match(styles, /\.shared-panel:not\(\.is-open\) > \.section-head \{[\s\S]*?flex-direction: row;/);
});


test('party capacity is twenty across the client and deployed RPC migrations', () => {
  assert.equal(MAX_PARTY, 20);
  assert.match(html, /最大20人/);
  assert.match(partyCapacityMigration, /create or replace function public\.apply_party_edit\(/i);
  assert.match(partyCapacityMigration, /create or replace function public\.apply_party_edit_v2\(/i);
  assert.match(partyCapacityMigration, /cardinality\(p_party_keys\) > 20/i);
  assert.match(partyCapacityMigration, /PARTY_MUST_HAVE_ZERO_TO_TWENTY_PERSONAS/);
  assert.match(partyCapacityMigration, /jsonb_array_length\(p_party_personas\) > 20/i);
  assert.match(partyCapacityMigration, /octet_length\(p_party_personas::text\) > 60000/i);
  assert.match(partyCapacityMigration, /revoke all on function public\.apply_party_edit_v2/i);
  assert.match(partyCapacityMigration, /grant execute on function public\.apply_party_edit_v2.*to authenticated/i);
});

test('one persona may occupy several party slots', () => {
  const duplicateSlots = read('../supabase/migrations/202612020001_allow_duplicate_persona_slots.sql');
  // Composition is positional, so the database must not require distinct keys.
  assert.doesNotMatch(duplicateSlots, /DUPLICATE_PERSONA_KEY/);
  assert.doesNotMatch(duplicateSlots, /DUPLICATE_PARTY_PLAYER_ASSIGNMENT/);
  assert.doesNotMatch(duplicateSlots, /DUPLICATE_LOCAL_PERSONA_SNAPSHOT/);
  assert.doesNotMatch(duplicateSlots, /count\(distinct k\)/i);
  // Capacity and per-slot field validation stay in force.
  assert.match(duplicateSlots, /cardinality\(p_party_keys\) > 20/i);
  assert.match(duplicateSlots, /revoke all on function public\.apply_party_edit_v2/i);
  assert.match(duplicateSlots, /grant execute on function public\.apply_party_edit_v2.*to authenticated/i);
  // Attribution compares per-key counts so a repeated slot is still credited.
  assert.match(duplicateSlots, /select distinct selected\.persona_key/);
});

test('a read-only member may correct PL names but not edit the composition', () => {
  const duplicateSlots = read('../supabase/migrations/202612020001_allow_duplicate_persona_slots.sql');
  const labelRpc = duplicateSlots.slice(duplicateSlots.indexOf('function public.set_party_slot_labels'));

  // The label RPC is separate from composition and only rewrites playerName.
  assert.match(labelRpc, /if not found or v_role not in \('owner','editor','viewer'\) then/);
  assert.match(labelRpc, /MEMBER_REQUIRED/);
  assert.doesNotMatch(labelRpc, /p_party_keys/);
  assert.match(labelRpc, /jsonb_set\(v_pick, '\{playerName\}', v_label, true\)/);
  assert.match(labelRpc, /PARTY_LABEL_COUNT_MISMATCH/);
  assert.match(labelRpc, /grant execute on function public\.set_party_slot_labels.*to authenticated/i);

  // Composition still requires an editor, unchanged.
  assert.match(duplicateSlots, /if not found or v_role not in \('owner','editor'\) then raise exception 'EDITOR_REQUIRED'/);

  // A member who never edits is still told apart from an unjoined visitor, on every
  // reply that can reach the client: the public read, poll, and edit RPCs all
  // return the shared snapshot helper.
  assert.match(duplicateSlots, /'can_edit_labels', coalesce\(v_member_role in \('owner', 'editor', 'viewer'\), false\)/);
  const snapshotFn = duplicateSlots.slice(
    duplicateSlots.indexOf('function public._party_session_snapshot'),
    duplicateSlots.indexOf('function public.read_public_party_session'),
  );
  assert.equal(
    (snapshotFn.match(/'can_edit_labels',coalesce\(v_role in \('owner','editor','viewer'\), false\)/g) || []).length,
    2,
    'both the closed and open snapshot replies carry the capability',
  );
  assert.match(sharedUi, /applyRoleCapability\(active, snapshot\)/);

  // The board gates the label editor separately from the composition editor.
  assert.match(app, /function canEditPersonaLabels\(\)[\s\S]*?controller\.canEditLabels/);
  assert.match(app, /data-player-name-index="\$\{originalIndex\}"[\s\S]*?canEditPersonaLabels\(\)/);
  assert.match(sharedUi, /canEditLabels,/);

  // A label-only draft is the one change a non-editor may save, and it must not
  // go through the composition RPC.
  assert.match(sharedUi, /const labelOnly = !canEdit\(\) && canEditLabels\(\) && labelOnlyChange\(keys, personas\)/);
  assert.match(sharedUi, /label: labelOnly \? 'slot_labels' : 'party_update'/);
  assert.match(sharedUi, /await getApi\(\)\.setSlotLabels\(/);
  assert.match(read('../js/shared-sessions.mjs'), /async setSlotLabels\(sessionId, expectedRevision, operationId, labels\)/);
});
test('label capability survives every snapshot path without widening the role', () => {
  // One normalizer keeps the client on owner/editor/public-viewer while carrying
  // the read-only label permission beside it.
  assert.match(sharedUi, /function applyRoleCapability\(session, snapshot\)/);
  assert.match(sharedUi, /typeof snapshot\.can_edit_labels === 'boolean'/);
  assert.match(sharedUi, /session\.role = snapshot\.role === 'viewer' \? 'public-viewer' : snapshot\.role/);
  // Every path that can report a role must go through that normalizer.
  const roleWrites = sharedUi.match(/(?:session|active)\.role = [^=]/g) || [];
  assert.equal(roleWrites.length, 1, "only applyRoleCapability may assign the role: " + roleWrites.length);
  assert.match(sharedUi, /function applySnapshot\(snapshot\)[\s\S]*?applyRoleCapability\(active, snapshot\)/);
  // A lost membership is handled like lost editor access, not retried forever.
  assert.match(sharedUi, /EDITOR_REQUIRED\|MEMBER_REQUIRED\|SESSION_ACCESS_DENIED/);
});

test('an older server without can_edit_labels keeps editors syncing', () => {
  // The flag exists so a read-only member can be told apart from an unjoined
  // visitor. An older server omits it; treating that as "no" silently stops
  // Realtime and polling for every owner and editor, so it must fall back.
  assert.match(
    sharedUi,
    /session\.canEditLabels = typeof snapshot\.can_edit_labels === 'boolean'\n\s*\? snapshot\.can_edit_labels\n\s*: \['owner', 'editor', 'viewer'\]\.includes\(snapshot\.role\);/,
  );
  // poll_party_session replies carry the raw membership role, so the fallback has
  // to cover viewer or a read-only member loses the label editor on every poll.
  assert.match(sharedUi, /function applyRoleCapability\(session, snapshot\)[\s\S]*?'viewer'\]\.includes\(snapshot\.role\)/);
  // Never an explicit false: that would lock out members on the old schema.
  assert.doesNotMatch(sharedUi, /canEditLabels = false;\n\s*\} else/);
});
test('LBT local persona snapshots are synchronized through authorized shared-session RPCs', () => {
  const localImport = read('../js/persona-import.mjs');
  assert.match(html, /LBT保存データを読み込む/);
  assert.match(html, /手動で創作人格を追加/);
  assert.match(localImport, /lbt_accounts_index/);
  assert.match(localImport, /lbt_account_/);
  assert.match(localImport, /lbt_v46_state/);
  assert.match(app, /personaSnapshotForShare/);
  assert.match(app, /getPartyPersonas: getShareablePartyPersonas/);
  assert.match(app, /applySharedPartySnapshot/);
  assert.match(app, /currentPartySnapshotSize/);
  assert.match(sharedUi, /party_personas/);
  assert.match(sharedUi, /samePartyState/);
  assert.match(client, /rpc\('apply_party_edit_v2'/);
  assert.match(personaSnapshotMigration, /add column if not exists party_personas jsonb/i);
  assert.match(personaSnapshotMigration, /create or replace function public\.apply_party_edit_v2/i);
  assert.match(personaSnapshotMigration, /jsonb_array_length\(p_party_personas\) > 6/i);
  assert.match(personaSnapshotMigration, /octet_length\(p_party_personas::text\) > 60000/i);
  assert.match(personaSnapshotMigration, /v_role not in \('owner','editor'\)/i);
  assert.match(personaSnapshotMigration, /UNKNOWN_PERSONA_KEY/);
  assert.match(personaSnapshotMigration, /party_personas',v_session\.party_personas/i);
  assert.match(personaSnapshotMigration, /revoke all on function public\.apply_party_edit_v2/i);
  assert.match(personaSnapshotMigration, /grant execute on function public\.apply_party_edit_v2.*to authenticated/i);
  assert.doesNotMatch(sharedUi, /同期・創作・手動追加の人格を含む編成は、現在クラウド共有に対応していません/);
  assert.match(app, /必要な人格データは共有セッションに含めて同期されます/);
  assert.match(app, /元のLBT保存データは変更しません/);
  assert.doesNotMatch(app, /URL・クラウド共有には含まれません/);
  assert.doesNotMatch(app, /追加人格は現在のクラウド共有セッションでは使用できません/);
});

test('shared snapshots persist bounded PL names and resistance fields without weakening persona allowlists', () => {
  assert.match(playerAssignmentMigration, /assignmentOnly/);
  assert.match(playerAssignmentMigration, /public\.party_persona_keys official where official\.persona_key=v_key/i);
  assert.match(playerAssignmentMigration, /char_length\(v_persona->>'playerName'\) > 80/i);
  assert.match(playerAssignmentMigration, /'resSlash',coalesce\(v_persona->'resSlash'/);
  assert.match(playerAssignmentMigration, /'resPierce',coalesce\(v_persona->'resPierce'/);
  assert.match(playerAssignmentMigration, /'resBlunt',coalesce\(v_persona->'resBlunt'/);
  assert.match(playerAssignmentMigration, /v_role not in \('owner','editor'\)/i);
  assert.match(app, /assignmentOnly: true/);
  // Snapshots are matched per slot, since one persona may occupy several slots.
  assert.match(app, /snapshotsByKey\.get\(snapshot\.key\)\.push/);
  assert.match(app, /const snapshot = takeSnapshot\(entry\.key\)/);
  assert.match(sharedUi, /currentPartyEntries\(\)/);
});

test('public viewing is anonymous and read-only while edit join is explicit and capacity-checked', () => {
  const readStart = publicViewMigration.indexOf('create or replace function public.read_public_party_session');
  const joinStart = publicViewMigration.indexOf('create or replace function public.join_public_party_session');
  const accessStart = publicViewMigration.indexOf('create or replace function public.set_public_party_access');
  const realtimeStart = publicViewMigration.indexOf('create or replace function public.can_receive_party_broadcast');
  assert.ok(readStart >= 0 && joinStart > readStart && accessStart > joinStart && realtimeStart > accessStart);
  const readFn = publicViewMigration.slice(readStart, joinStart);
  const joinFn = publicViewMigration.slice(joinStart, accessStart);
  const accessFn = publicViewMigration.slice(accessStart, realtimeStart);
  assert.match(readFn, /security definer/i);
  assert.match(readFn, /public_view_enabled/);
  assert.match(readFn, /auth\.uid\(\)/);
  assert.match(readFn, /'role', case when v_member_role in \('owner', 'editor'\) then v_member_role else 'public-viewer' end/);
  assert.match(publicViewMigration, /grant execute on function public\.read_public_party_session\(uuid\) to anon, authenticated/i);
  assert.match(joinFn, /for update/);
  assert.match(joinFn, /public_edit_enabled/);
  assert.match(joinFn, /SESSION_MEMBER_LIMIT/);
  assert.match(joinFn, /USER_SESSION_LIMIT/);
  assert.match(joinFn, /role = 'editor'/);
  assert.match(joinFn, /set role = 'editor', display_name = v_display_name/);
  assert.match(joinFn, /r\.status = 'revoked'/);
  assert.match(accessFn, /if not found or v_owner <> v_user_id then\s*raise exception 'OWNER_REQUIRED'/);
  assert.doesNotMatch(accessFn, /delete from public\.session_members/i);
  assert.match(accessFn, /PUBLIC_EDIT_REQUIRES_VIEW/);
  assert.match(sharedUi, /const editEnabled = viewEnabled && \$\('#shared-public-edit-enabled'\)\.checked/);
  assert.match(sharedUi, /\$\('#shared-public-edit-enabled'\)\.disabled = Boolean\(active\.controlBusy\) \|\| active\.publicViewEnabled === false/);
  assert.match(publicViewMigration, /add column if not exists public_view_enabled boolean not null default false/i);
  assert.match(publicViewMigration, /add column if not exists public_edit_enabled boolean not null default false/i);
  assert.match(publicViewMigration, /public_view_enabled boolean not null default false/i);
  assert.match(publicViewMigration, /public_edit_enabled boolean not null default false/i);
  assert.doesNotMatch(publicViewMigration, /update public\.party_sessions\s+set public_view_enabled = false/i);
  const createSession = publicViewMigration.slice(
    publicViewMigration.indexOf('create or replace function public.create_party_session'),
    readStart,
  );
  assert.match(createSession, /insert into public\.party_sessions[\s\S]*?values \(v_title, v_user_id, false, false\)/);
  assert.match(accessFn, /PUBLIC_EDIT_REQUIRES_VIEW/);
  assert.equal((publicViewMigration.match(/as \$\$/g) || []).length, (publicViewMigration.match(/^\$\$;$/gm) || []).length);
  assert.doesNotMatch(publicViewMigration, /as \$\n|^\$;$/m);
});

test('Realtime private-only mode is documented as a production prerequisite', () => {
  const setup = read('../docs/shared-sessions-setup.md');
  assert.match(setup, /Allow public access to channels/);
  assert.match(setup, /を \*\*OFF\*\*/);
  assert.match(setup, /realtime\.messages/);
  assert.match(setup, /config\.private: true/);
});

test('Realtime only broadcasts revision metadata to current authenticated editors', () => {
  const broadcastStart = publicViewMigration.indexOf('create or replace function public.broadcast_party_revision');
  const policyStart = publicViewMigration.indexOf('create policy party_editors_receive_revision_broadcast');
  assert.ok(broadcastStart >= 0 && policyStart > broadcastStart);
  const broadcast = publicViewMigration.slice(broadcastStart, policyStart);
  assert.match(broadcast, /realtime\.send/);
  assert.match(broadcast, /jsonb_build_object\('revision', new\.revision\)/i);
  assert.match(broadcast, /private => true/i);
  assert.doesNotMatch(broadcast, /party_personas|party_keys/);
  assert.match(publicViewMigration, /public\.can_receive_party_broadcast\(\(select realtime\.topic\(\)\)\)/);
  assert.match(publicViewMigration, /m\.role in \('owner', 'editor'\)/);
  assert.match(client, /\.channel\('party:' \+ sessionId, \{ config: \{ private: true \} \}\)/);
  assert.match(client, /\.on\('broadcast', \{ event: 'party_changed' \}/);
  assert.match(client, /client\.removeChannel\(channel\)/);
});

test('public snapshot cache is short-lived and can never restore edit privileges', () => {
  assert.match(client, /sessionStorage/);
  assert.match(client, /const authenticated = Boolean\(authData\.session\)/);
  assert.match(client, /if \(!force && !authenticated && typeof sessionStorage/);
  assert.match(client, /if \(!authenticated && data\?\.status === 'ok'/);
  assert.match(client, /Date\.now\(\) - cached\.savedAt < 60000/);
  assert.match(client, /role: 'public-viewer', _fromCache: true/);
  assert.match(client, /data: \{ \.\.\.data, role: 'public-viewer' \}/);
  assert.match(sharedUi, /閲覧中は自動同期・定期通信を行いません/);
  assert.match(sharedUi, /必要に応じて「編成を更新」を押してください/);
});

test('removing an editor blocks rejoining with the same anonymous account', () => {
  const removeStart = publicViewMigration.indexOf('create or replace function public.remove_party_session_member');
  const accessStart = publicViewMigration.indexOf('create or replace function public.set_public_party_access');
  const joinStart = publicViewMigration.indexOf('create or replace function public.join_public_party_session');
  assert.ok(removeStart >= 0 && accessStart > removeStart);
  const removeFn = publicViewMigration.slice(removeStart, accessStart);
  const joinFn = publicViewMigration.slice(joinStart, removeStart);
  assert.match(removeFn, /insert into public\.session_access_requests/);
  assert.match(removeFn, /status = 'revoked'/);
  assert.match(removeFn, /rejoin_blocked',true/);
  assert.match(publicViewMigration, /revoke all on function public\.remove_party_session_member\(uuid,uuid\) from public, anon/i);
  assert.match(publicViewMigration, /grant execute on function public\.remove_party_session_member\(uuid,uuid\) to authenticated/i);
  assert.match(joinFn, /r\.status = 'revoked'/);
  assert.match(publicViewMigration, /create trigger party_session_member_broadcast[\s\S]*?after insert or delete or update on public\.session_members/i);
  assert.match(publicViewMigration, /event => 'membership_changed'/);
  assert.match(client, /\.on\('broadcast', \{ event: 'membership_changed' \}/);
  assert.match(sharedUi, /payload\?\._event === 'membership_changed'/);
  assert.match(sharedUi, /編集参加権限が解除されたため保存できません/);
  assert.match(sharedUi, /既存の編集参加者は個別に解除できます/);
});


test('database creation stays private until the new client explicitly enables public defaults', () => {
  const failureModes = read('../docs/shared-sessions-failure-modes.md');
  const createStart = publicViewMigration.indexOf('create or replace function public.create_party_session');
  const readStart = publicViewMigration.indexOf('create or replace function public.read_public_party_session');
  assert.ok(createStart >= 0 && readStart > createStart);
  const createFn = publicViewMigration.slice(createStart, readStart);
  assert.match(publicViewMigration, /add column if not exists public_view_enabled boolean not null default false/i);
  assert.match(publicViewMigration, /add column if not exists public_edit_enabled boolean not null default false/i);
  assert.match(publicViewMigration, /public_view_enabled boolean not null default false/i);
  assert.match(publicViewMigration, /public_edit_enabled boolean not null default false/i);
  assert.doesNotMatch(publicViewMigration, /update public\.party_sessions\s+set public_view_enabled = false/i);
  assert.ok(createFn.includes('values (v_title, v_user_id, false, false)'));
  assert.match(design, /追加カラムの `DEFAULT false` により既存スペースは従来どおり非公開/);
  assert.match(design, /公開編集を停止すると新規参加だけを拒否する/);
  assert.match(design, /公開編集OFFは新しいjoinを拒否する一方、既存editorのreadとBroadcast認可を維持する/);
  assert.match(design, /ownerによる個別解除後は、同じ匿名Auth IDの再joinが `42501` で拒否され/);
  assert.doesNotMatch(design, /編集停止後に非owner membershipが消え/);
  assert.match(design, /テスト用auth.users／party_sessionsレコードも0件だった/);
  assert.doesNotMatch(design, /公開編集を全体停止すると発行者以外の `session_members` を削除する/);
  const createUiStart = sharedUi.indexOf('async function createSession()');
  const createUiEnd = sharedUi.indexOf('function sessionSwitchError()', createUiStart);
  const createUi = sharedUi.slice(createUiStart, createUiEnd);
  assert.ok(createUi.indexOf('getApi().createSession') < createUi.indexOf('getApi().setPublicAccess(result.session_id, true, true)'));
  assert.ok(createUi.indexOf('getApi().setPublicAccess(result.session_id, true, true)') < createUi.indexOf('activateSession(result.session_id, result)'));
  assert.match(createUi, /非公開のままです/);
  assert.match(design, /RPCは新規作成時も両方falseを明示する/);
  assert.match(design, /新UIは作成直後に `set_public_party_access\(true, true\)`/);
  assert.match(failureModes, /DB関数で作成した新規スペースも両方falseで開始し、新UIが作成直後にowner専用RPCで公開・編集を有効化する/);
  const opens = (publicViewMigration.match(/as \$\$/g) || []).length;
  const closes = (publicViewMigration.match(/^\$\$;$/gm) || []).length;
  assert.equal(opens, closes, 'all PL/pgSQL dollar-quoted bodies must be closed');
  assert.doesNotMatch(publicViewMigration, /as \$\n|^\$;$/m);
});



test('design documentation matches verified database membership lifecycle and capacity tests', () => {
  const smoke = read('../docs/shared-sessions-design.md');
  assert.match(smoke, /公開編集OFFは新しいjoinを拒否する一方、既存editorのreadとBroadcast認可を維持する/);
  assert.match(smoke, /ownerによる個別解除後は、同じ匿名Auth IDの再joinが `42501` で拒否され/);
  assert.match(smoke, /owner込み20名に達している場合の21人目のjoinは `53300` で拒否される/);
  assert.match(smoke, /1ユーザーの編集membershipが19件ある状態では20件目が成功し、21件目は `53300` で拒否される/);
  assert.doesNotMatch(smoke, /編集停止後に非owner membershipが消え/);
});

test('checked-in production migration filename matches the applied Supabase migration version', () => {
  const design = read('../docs/shared-sessions-design.md');
  const setup = read('../docs/shared-sessions-setup.md');
  assert.match(publicViewMigration, /public_view_enabled boolean not null default false/i);
  assert.match(design, /20261117155808_public_view_open_edit_realtime/);
  assert.match(setup, /migration version `20261117155808` として適用済み/);
  assert.doesNotMatch(design + setup, /202611170001_public_view_open_edit_realtime/);
});

test('public shared links ask new visitors to choose edit participation or read-only viewing', () => {
  const routeStart = sharedUi.indexOf('async function initializeRoute(route)');
  const routeEnd = sharedUi.indexOf('async function chooseSharedAccess(mode)', routeStart);
  const route = sharedUi.slice(routeStart, routeEnd);
  const choiceStart = sharedUi.indexOf('async function chooseSharedAccess(mode)');
  const choiceEnd = sharedUi.indexOf('async function handleSharedClick(event)', choiceStart);
  const choice = sharedUi.slice(choiceStart, choiceEnd);

  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  assert.match(route, /const snapshot = await getApi\(\)\.readPublicSession\(sessionId(?:, \{ force: true \})?\)/);
  assert.match(route, /\['owner', 'editor'\]\.includes\(snapshot\.role\)/);
  assert.match(route, /pendingJoinChoice = snapshot/);
  assert.doesNotMatch(route, /await activateSession\(sessionId\);/);
  assert.match(choice, /snapshot\.public_edit_enabled === false/);
  assert.match(choice, /rememberDisplayName\(chosenName\)/);
  assert.match(choice, /await activateSession\(snapshot\.session_id, snapshot\)/);
  assert.match(choice, /if \(joinAsEditor\) await enterEditMode\(\)/);
  assert.match(sharedUi, /chooseSharedAccess\('editor'\)/);
  assert.match(sharedUi, /chooseSharedAccess\('viewer'\)/);

  assert.match(html, /id="shared-join-as-editor">参加者として参加/);
  assert.match(html, /id="shared-join-as-viewer">閲覧のみ/);
  assert.match(html, /id="shared-choice-display-name"/);
  assert.match(html, /id="shared-create-tools"/);
  assert.match(styles, /\.shared-join-choice-actions/);
  assert.match(styles, /#shared-create-tools\[hidden\]/);
});

test('opening the shared workspace list does not create anonymous Auth identities', () => {
  const start = client.indexOf('async listSessions()');
  const end = client.indexOf('async createSession(', start);
  const listMethod = client.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(listMethod, /client\.auth\.getSession\(\)/);
  assert.match(listMethod, /if \(!authData\.session\) return \[\]/);
  assert.match(listMethod, /return rpc\('list_my_party_sessions'\)/);
  assert.doesNotMatch(listMethod, /signInAnonymously|captchaToken/);
});

test('recently opened shared spaces remain discoverable without restoring stale edit privileges', () => {
  const values = new Map();
  const storage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
  };
  const firstId = '123e4567-e89b-42d3-a456-426614174000';
  const secondId = '123e4567-e89b-42d3-a456-426614174001';

  assert.equal(rememberKnownSharedSession(firstId, '攻略共有スペース', storage), true);
  assert.equal(rememberKnownSharedSession(secondId, '検証用スペース', storage), true);
  assert.deepEqual(readKnownSharedSessions(storage), [
    { session_id: secondId, title: '検証用スペース' },
    { session_id: firstId, title: '攻略共有スペース' },
  ]);
  assert.equal(rememberKnownSharedSession(firstId, '攻略共有スペース・更新', storage), true);
  assert.equal(readKnownSharedSessions(storage)[0].title, '攻略共有スペース・更新');

  for (let index = 2; index < 11; index += 1) {
    const suffix = String(index).padStart(12, '0');
    rememberKnownSharedSession('123e4567-e89b-42d3-a456-' + suffix, '履歴 ' + index, storage);
  }
  assert.equal(readKnownSharedSessions(storage).length, 8, 'the local history is bounded');
  assert.equal(rememberKnownSharedSession('not-a-session-id', 'invalid', storage), false);
  assert.equal(forgetKnownSharedSession(firstId, storage), true);
  assert.equal(readKnownSharedSessions(storage).some((item) => item.session_id === firstId), false);

  assert.match(sharedUi, /rememberKnownSharedSession\(snapshot\.session_id \|\| sessionId/);
  assert.match(sharedUi, /readKnownSharedSessions\(\)/);
  assert.match(sharedUi, /rememberedOnly: true/);
  assert.match(sharedUi, /item\.rememberedOnly \? '再接続' : '開く'/);
  assert.match(sharedUi, /forgetKnownSharedSession\(session\.sessionId\)/);
  assert.match(sharedUi, /前回利用した共有スペース · 接続時に権限を再確認します/);
});

test('anonymous Auth retention avoids unsafe cascading cleanup of shared workspaces', () => {
  assert.match(migration, /owner_user_id uuid not null references auth\.users\(id\) on delete cascade/i);
  assert.match(migration, /user_id uuid not null references auth\.users\(id\) on delete cascade/i);
  assert.match(design, /Anonymous Authユーザーは自動削除されない/);
  assert.match(design, /自動削除ジョブは設けず/);
  assert.match(read('../docs/shared-sessions-setup.md'), /その一括削除を実行しないでください/);
});


test('Turnstile is required only when a new anonymous Auth identity must be created', () => {
  const authCheckStart = client.indexOf('async needsAnonymousAuth()');
  const authCheckEnd = client.indexOf('async readPublicSession', authCheckStart);
  const authCheck = client.slice(authCheckStart, authCheckEnd);
  assert.ok(authCheckStart >= 0 && authCheckEnd > authCheckStart);
  assert.ok(authCheck.includes('client.auth.getSession()'));
  assert.ok(authCheck.includes('return !authData.session;'));
  assert.doesNotMatch(authCheck, /signInAnonymously|captchaToken/);

  const createStart = sharedUi.indexOf('async function createSession()');
  const createEnd = sharedUi.indexOf('function sessionSwitchError()', createStart);
  const createUi = sharedUi.slice(createStart, createEnd);
  const joinStart = sharedUi.indexOf('async function enterEditMode()');
  const joinEnd = sharedUi.indexOf('async function refreshActiveSnapshot()', joinStart);
  const joinUi = sharedUi.slice(joinStart, joinEnd);
  assert.ok(createStart >= 0 && createEnd > createStart);
  assert.ok(joinStart >= 0 && joinEnd > joinStart);
  assert.ok(createUi.includes('if (await getApi().needsAnonymousAuth()) {'));
  assert.ok(joinUi.includes('if (await getApi().needsAnonymousAuth()) {'));
  assert.ok(createUi.includes('await initializeTurnstile();'));
  assert.ok(joinUi.includes('await initializeTurnstile();'));
});


test('anonymous editor removal blocks the same Auth ID, not a verified person', () => {
  assert.match(sharedUi, /この匿名Auth IDはこの共有スペースへ再参加できなくなります/);
  assert.match(sharedUi, /新しい匿名IDを作ると、公開編集がONの間は再参加できます/);
  assert.match(design, /ブラウザデータ削除や別端末から新しい匿名IDを発行すれば/);
  assert.match(read('../docs/shared-sessions-failure-modes.md'), /新しい匿名IDまでは遮断できない/);
  assert.match(read('../docs/shared-sessions-setup.md'), /本人そのものを恒久的に遮断する機能ではありません/);
});

test('active editors can update only their own display name and notify the workspace in realtime', () => {
  assert.equal((displayNameMigration.match(/\bas \$\$/g) || []).length, 1);
  assert.equal((displayNameMigration.match(/^\$\$;$/gm) || []).length, 1);
  assert.match(displayNameMigration, /auth\.uid\(\)/);
  assert.match(displayNameMigration, /m\.user_id = v_user_id/);
  assert.match(displayNameMigration, /v_role not in \('owner', 'editor'\)/);
  assert.match(displayNameMigration, /set display_name = v_display_name/);
  assert.match(displayNameMigration, /revoke all on function public\.update_my_party_session_display_name\(uuid, text\)\s+from public, anon, authenticated/i);
  assert.match(displayNameMigration, /grant execute on function public\.update_my_party_session_display_name\(uuid, text\)\s+to authenticated/i);
  assert.match(publicViewMigration, /after insert or delete or update on public\.session_members/);
  assert.match(publicViewMigration, /event => 'membership_changed'/);
  assert.match(client, /async updateMemberDisplayName\(sessionId, displayName\)/);
  assert.match(client, /rpc\('update_my_party_session_display_name'/);
  assert.match(sharedUi, /function scheduleDisplayNameSync\(/);
  assert.match(sharedUi, /addEventListener\('input'/);
  assert.match(sharedUi, /addEventListener\('compositionend'/);
  assert.match(sharedUi, /DISPLAY_NAME_SYNC_DELAY_MS = 450/);
  assert.match(sharedUi, /void refreshSessions\(\)/);
  assert.match(sharedUi, /表示名を共有先へ同期できませんでした/);
});


test('new rooms default to six total members and room masters control the cap', () => {
  assert.match(memberCapacityMigration, /add column if not exists member_limit integer not null default 6/i);
  assert.match(memberCapacityMigration, /update public\.party_sessions\s+set member_limit = 20/i);
  assert.match(memberCapacityMigration, /alter column member_limit set default 6/i);
  assert.match(memberCapacityMigration, /check \(member_limit between 1 and 20\)/i);
  assert.match(memberCapacityMigration, /before insert on public\.session_members/i);
  assert.match(memberCapacityMigration, /for update/i);
  assert.match(memberCapacityMigration, /v_member_count >= v_member_limit/i);
  assert.match(memberCapacityMigration, /create or replace function public\.set_party_session_member_limit/i);
  assert.match(memberCapacityMigration, /p_member_limit < v_member_count/i);
  assert.match(memberCapacityMigration, /grant execute on function public\.set_party_session_member_limit\(uuid,integer\) to authenticated/i);
  assert.match(memberCapacityMigration, /'member_limit', s\.member_limit/i);
  assert.match(memberCapacityMigration, /'member_limit',v_member_limit/i);
  assert.match(sharedUi, /async function updateMemberLimit\(\)/);
  assert.match(sharedUi, /setMemberLimit\(session\.sessionId, nextLimit\)/);
  assert.match(client, /set_party_session_member_limit/);
  assert.match(html, /最大参加人数（ルームマスター含む）/);
  assert.match(design, /新規ルームの初期上限は6名/);
  assert.match(design, /現在の参加人数を下回れない/);
  assert.match(read('../docs/shared-sessions-setup.md'), /ルームマスターは1〜20名/);
  assert.equal((memberCapacityMigration.match(/(?:as|do) \$\$/gi) || []).length, (memberCapacityMigration.match(/^\$\$;$/gm) || []).length);
});


test('shared party matrix attributes each persona to its adding member and follows display-name changes', () => {
  assert.match(contributorMigration, /create table if not exists public\.party_session_persona_authors/i);
  assert.match(contributorMigration, /alter table public\.party_session_persona_authors enable row level security/i);
  assert.match(contributorMigration, /revoke all on table public\.party_session_persona_authors from public, anon, authenticated/i);
  assert.match(contributorMigration, /auth\.uid\(\)/);
  assert.match(contributorMigration, /not \(v_key = any\(coalesce\(old\.party_keys/);
  assert.match(contributorMigration, /delete from public\.party_session_persona_authors[\s\S]*?not \(a\.persona_key = any/);
  assert.match(contributorMigration, /first_additions as[\s\S]*?order by session_id, persona_key, revision/i);
  assert.match(contributorMigration, /e\.revision = 1/);
  assert.match(contributorMigration, /create trigger party_session_persona_author_tracking[\s\S]*?after update of party_keys on public\.party_sessions/i);
  assert.match(contributorMigration, /create or replace function public\._party_personas_with_contributors/i);
  assert.match(contributorMigration, /'addedByDisplayName', author\.display_name/);
  assert.match(contributorMigration, /party_personas',public\._party_personas_with_contributors/);
  assert.match(contributorMigration, /party_personas', public\._party_personas_with_contributors/);
  assert.match(contributorMigration, /update public\.party_session_persona_authors[\s\S]*?set display_name = v_display_name[\s\S]*?and user_id = v_user_id/);
  assert.match(contributorMigration, /revoke all on function public\.update_my_party_session_display_name\(uuid, text\)[\s\S]*?from public, anon, authenticated/i);
  assert.doesNotMatch(contributorMigration, /grant execute on function public\.party_session_persona_authors/i);

  assert.match(app, /entry\.playerName \|\| entry\.addedByDisplayName \|\| 'PL未設定'/);
  // Contributor names are resolved per slot, so repeated personas keep their own author.
  assert.match(app, /snapshot\?\.addedByDisplayName/);
  assert.match(app, /addedByDisplayName: currentSharedContributorName\(\)/);
  assert.match(sharedUi, /getDisplayName: \(\) => active \? displayName\(\) : ''/);
  assert.match(sharedUi, /function refreshContributorNames\(session\)/);
  assert.match(sharedUi, /void refreshContributorNames\(session\)/);
  assert.match(sharedUi, /bridge\.setPartyKeys\(session\.lastSavedKeys, session\.lastSavedPersonas\)/);
  assert.match(sharedUi, /key !== 'addedByDisplayName'/);
});

test('a server without the label RPC degrades instead of retrying forever', () => {
  // PostgREST reports PGRST202 for a function the migration has not created yet.
  assert.match(sharedUi, /function isMissingRpc\(error\)/);
  assert.match(sharedUi, /PGRST202\|Could not find the function\|does not exist/);
  // A label write against that server stops offering the editor and drops the
  // retry, because the same operation ID can never succeed there.
  assert.match(sharedUi, /operation\.labelsOnly && isMissingRpc\(error\)/);
  assert.match(sharedUi, /session\.labelsUnsupported = true;/);
  assert.match(sharedUi, /session\.retry = null;/);
  assert.match(sharedUi, /function canEditLabels\(\)[\s\S]*?if \(active\.labelsUnsupported\) return false;/);
  // Composition rights are unaffected: a missing label RPC is not lost access.
  assert.doesNotMatch(sharedUi, /isMissingRpc[\s\S]{0,160}accessRevoked = true/);
});

test('a save does not discard edits typed while it was in flight', () => {
  // Adopting the saved snapshot re-renders from the server copy. Doing that
  // unconditionally threw away anything typed between the request and its reply,
  // which is easy to hit because each keystroke change triggers a save.
  const sendSave = sharedUi.slice(
    sharedUi.indexOf('async function sendSave(session, operation)'),
    sharedUi.indexOf('async function retrySave()'),
  );
  assert.ok(sendSave.length > 0);
  assert.match(
    sendSave,
    /if \(samePartyState\(currentKeys\(\), currentPersonas\(\), operation\.keys, operation\.personas\)\) \{\n\s*bridge\.setPartyKeys\(/
  );
  // The draft that arrived mid-flight must still be saved once the request ends.
  assert.match(
    sendSave,
    /if \(!session\.retry && !session\.incomingState\n\s*&& !samePartyState\(currentKeys\(\), currentPersonas\(\), session\.lastSavedKeys, session\.lastSavedPersonas\)\) \{\n\s*onPartyChanged\(\);/
  );
});
