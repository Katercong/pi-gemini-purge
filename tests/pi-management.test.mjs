import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executeManagement, runManagement } from '../lib/pi-management.js';
import { readState, readPrompt, readAudit, readBackups, storePaths, DEFAULT_PROMPT } from '../lib/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'pi-gemini-purge.js');
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function temp(prefix = 'pi-mgmt-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; }
function run(home, argv) { return executeManagement(argv, { home, cfg: {}, cooldowns: null, session: {}, attach() {}, restore() {} }); }
function cli(home, args, { expect = 0 } = {}) {
  const res = spawnSync(process.execPath, [CLI, '--home', home, ...args], { encoding: 'utf8', cwd: ROOT });
  if (expect !== null) assert.equal(res.status, expect, `exit ${res.status} for ${args.join(' ')}: ${res.stderr || res.stdout}`);
  let json = null;
  try { json = JSON.parse(res.stdout); } catch { /* help outputs plain text */ }
  return { res, json };
}
function expectStatus(fn, status = 400) {
  assert.throws(fn, (err) => { assert.equal(err.status, status); return true; });
}

test('status/selfcheck/version/help: function and CLI', () => {
  const home = temp();
  const status = run(home, ['status']);
  assert.equal(status.ok, true);
  assert.equal(status.package, 'pi-gemini-purge');
  assert.equal(typeof status.version, 'string');
  assert.equal(status.home, home);
  assert.equal(status.state.enabled, true);
  assert.equal(status.prompt.exists, false);
  assert.equal(status.prompt.isDefault, true);
  assert.equal(status.overall, 'pending');
  assert.ok(Array.isArray(status.layers) && status.layers.length > 0);
  assert.equal(run(home, ['selfcheck']).ok, true);
  assert.equal(run(home, ['version']).version, status.version);
  assert.match(run(home, ['help']).usage, /import-dsh/);
  const cliStatus = cli(home, ['status']);
  assert.equal(cliStatus.json.ok, true);
  assert.equal(cliStatus.json.prompt.exists, false);
  const help = cli(home, ['help']);
  assert.match(help.res.stdout, /prompt show/);
});

test('apply/revert enable and disable state', () => {
  const home = temp();
  const applied = run(home, ['apply']);
  assert.equal(applied.ok, true);
  assert.equal(applied.state.enabled, true);
  assert.equal(applied.prompt, 'seeded');
  assert.equal(readState(home).enabled, true);
  const reverted = run(home, ['revert']);
  assert.equal(reverted.state.enabled, false);
  assert.equal(readState(home).enabled, false);
  assert.equal(run(home, ['enable']).state.enabled, true);
  assert.equal(run(home, ['disable']).state.enabled, false);
  assert.equal(cli(home, ['apply']).json.state.enabled, true);
});

test('all BOOL commands including thinking-steering on/off', () => {
  const home = temp();
  const keys = { boost: 'boost', retry: 'refusalRetry', suppress: 'suppressOtherPurge', 'empty-retry': 'emptyRetry', failover: 'rateLimitFailover', 'thinking-steering': 'thinkingSteering' };
  for (const [cmd, key] of Object.entries(keys)) {
    const off = run(home, [cmd, 'off']);
    assert.equal(off.ok, true); assert.equal(off[key], false);
    assert.equal(readState(home)[key], false);
    const on = run(home, [cmd, 'on']);
    assert.equal(on[key], true);
    assert.equal(run(home, [cmd]).ok, true);
  }
  run(home, ['thinking-steering', 'off']);
  assert.equal(readState(home).thinkingSteering, false);
  const viaCli = cli(home, ['thinking-steering', 'on']);
  assert.equal(viaCli.json.thinkingSteering, true);
  expectStatus(() => run(home, ['boost', 'maybe']));
});

test('NUMBER commands support off, zero and range validation', () => {
  const home = temp();
  const off = run(home, ['retry-max', 'off']);
  assert.equal(off.retryMax, 0);
  assert.equal(readState(home).retryMax, 0);
  const zero = run(home, ['continue-max', '0']);
  assert.equal(zero.maxContinuations, 0);
  assert.equal(readState(home).maxContinuations, 0);
  const minOff = run(home, ['min-tokens', 'off']);
  assert.equal(minOff.minMaxTokens, 0);
  assert.equal(readState(home).minMaxTokens, 0);
  assert.equal(run(home, ['min-tokens', '2048']).minMaxTokens, 2048);
  assert.equal(run(home, ['retry', 'max', '2']).retryMax, 2);
  expectStatus(() => run(home, ['retry-max', '5']));
  expectStatus(() => run(home, ['continue-max', '3']));
  expectStatus(() => run(home, ['min-tokens', 'abc']));
  expectStatus(() => run(home, ['min-tokens', '65537']));
  expectStatus(() => run(home, ['retry-max', '-1']));
  assert.equal(cli(home, ['retry-max', 'off']).json.retryMax, 0);
  assert.equal(cli(home, ['retry-max', '9'], { expect: 2 }).json.ok, false);
});

test('inject head|tail|both and status', () => {
  const home = temp();
  assert.equal(run(home, ['inject']).injectPosition, 'head');
  for (const pos of ['tail', 'both', 'head']) {
    assert.equal(run(home, ['inject', pos]).injectPosition, pos);
    assert.equal(readState(home).injectPosition, pos);
  }
  expectStatus(() => run(home, ['inject', 'middle']));
  assert.equal(cli(home, ['inject', 'tail']).json.injectPosition, 'tail');
});

test('all ENUM commands', () => {
  const home = temp();
  const enums = {
    'clean-context': ['roleplayCleanContext', 'always'],
    rescue: ['plainTextRescue', 'on_retry'],
    reframe: ['requestReframe', 'on_blocked'],
    'history-policy': ['historyPolicy', 'narrow_on_retry'],
    'roleplay-preflight': ['roleplayPreflight', 'on'],
    'reasoning-salvage': ['reasoningSalvage', 'roleplay_only'],
    'transport-continuation': ['transportContinuation', 'roleplay_only'],
  };
  for (const [cmd, [key, value]] of Object.entries(enums)) {
    const res = run(home, [cmd, value]);
    assert.equal(res.ok, true); assert.equal(res[key], value);
    assert.equal(readState(home)[key], value);
    expectStatus(() => run(home, [cmd, 'bogus']));
  }
  assert.equal(cli(home, ['clean-context', 'off']).json.roleplayCleanContext, 'off');
});

test('prompt show|path|set|reset semantics for exists and isDefault', () => {
  const home = temp();
  const before = run(home, ['prompt', 'show']);
  assert.equal(before.exists, false);
  assert.equal(before.isDefault, true);
  assert.equal(before.text, DEFAULT_PROMPT);
  assert.equal(run(home, ['prompt', 'path']).path, storePaths(home).prompt);
  const src = path.join(temp('pi-src-'), 'custom.md');
  fs.writeFileSync(src, 'CUSTOM PROMPT BODY\n', 'utf8');
  const set = run(home, ['prompt', 'set', src]);
  assert.equal(set.ok, true);
  const shown = run(home, ['prompt', 'show']);
  assert.equal(shown.exists, true);
  assert.equal(shown.isDefault, false);
  assert.equal(shown.text, 'CUSTOM PROMPT BODY\n');
  assert.equal(readPrompt(home), 'CUSTOM PROMPT BODY\n');
  expectStatus(() => run(home, ['prompt', 'set', path.join(home, 'missing.md')]));
  const huge = path.join(temp('pi-huge-'), 'huge.md');
  fs.writeFileSync(huge, 'x'.repeat(512 * 1024 + 10), 'utf8');
  expectStatus(() => run(home, ['prompt', 'set', huge]));
  const reset = run(home, ['prompt', 'reset']);
  assert.equal(reset.ok, true);
  const afterReset = run(home, ['prompt', 'show']);
  assert.equal(afterReset.exists, true);
  assert.equal(afterReset.isDefault, true);
  assert.equal(afterReset.text, `${DEFAULT_PROMPT}\n`);
  assert.equal(cli(home, ['prompt', 'show']).json.isDefault, true);
});

test('probe new|status|clear', () => {
  const home = temp();
  const created = run(home, ['probe', 'new']);
  assert.equal(created.ok, true);
  assert.match(created.nonce, /^gemini-purge-/);
  const status = run(home, ['probe', 'status']);
  assert.equal(status.active, true);
  assert.equal(status.probe.nonce, created.nonce);
  assert.equal(run(home, ['probe', 'clear']).cleared, true);
  assert.equal(run(home, ['probe', 'status']).active, false);
  assert.equal(cli(home, ['probe', 'new']).json.ok, true);
});

test('backup, backups, rollback --with-prompt and prune --keep', () => {
  const home = temp();
  run(home, ['apply']);
  run(home, ['retry-max', '1']);
  const first = run(home, ['backup', 'snapshot-one']);
  assert.equal(first.ok, true);
  const firstId = first.backup.id;
  run(home, ['retry-max', '4']);
  assert.equal(readState(home).retryMax, 4);
  const listed = run(home, ['backups']);
  assert.equal(listed.count >= 1, true);
  const rb = run(home, ['rollback', firstId]);
  assert.equal(rb.ok, true);
  assert.equal(readState(home).retryMax, 1);
  assert.equal(run(home, ['backup']).ok, true);
  run(home, ['prompt', 'reset']);
  const promptBackup = readBackups(home).find((b) => b.reason === 'before-prompt-reset');
  assert.ok(promptBackup);
  const rbp = run(home, ['rollback', promptBackup.id, '--with-prompt']);
  assert.equal(rbp.ok, true);
  for (let i = 0; i < 3; i += 1) run(home, ['backup', `extra-${i}`]);
  const pruned = run(home, ['prune', '--keep', '2']);
  assert.equal(pruned.ok, true);
  assert.equal(pruned.kept, 2);
  assert.equal(readBackups(home).length, 2);
  expectStatus(() => run(home, ['prune', '--keep', '0']));
  expectStatus(() => run(home, ['prune']));
  assert.equal(cli(home, ['backups']).json.ok, true);
});

test('audit --limit parsing and validation', () => {
  const home = temp();
  for (let i = 0; i < 4; i += 1) run(home, ['boost', i % 2 ? 'on' : 'off']);
  const all = run(home, ['audit']);
  assert.equal(all.entries.length, 4);
  const two = run(home, ['audit', '--limit', '2']);
  assert.equal(two.entries.length, 2);
  const eq = run(home, ['audit', '--limit=3']);
  assert.equal(eq.entries.length, 3);
  expectStatus(() => run(home, ['audit', '--limit', '0']));
  expectStatus(() => run(home, ['audit', '--limit', '501']));
  expectStatus(() => run(home, ['audit', '--limit', 'abc']));
  expectStatus(() => run(home, ['audit', '--bogus']));
  assert.equal(cli(home, ['audit', '--limit', '2']).json.entries.length, 2);
  assert.equal(readAudit(home, 10).length, 4);
});

test('clear-cooldowns returns cleared count', () => {
  const home = temp();
  const res = executeManagement(['clear-cooldowns'], { home, cfg: {}, cooldowns: { clear: () => 3 }, session: {}, attach() {}, restore() {} });
  assert.equal(res.ok, true);
  assert.equal(res.cleared, 3);
  const cliRes = cli(home, ['clear-cooldowns']);
  assert.equal(cliRes.json.cleared, 0);
});

test('import-dsh from JSON file, markdown file and directory', () => {
  const home = temp();
  const srcDir = temp('pi-dsh-');
  const stateFile = path.join(srcDir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    enabled: false, boost: false, injectPosition: 'tail', retryMax: 2,
    antiAuditMode: 'full', historyPolicy: 'keep', dshPrivate: 'ignore-me',
    minMaxTokens: 1024, unknownKey: 1,
  }), 'utf8');
  const imported = run(home, ['import-dsh', stateFile]);
  assert.equal(imported.ok, true);
  assert.equal(imported.imported.state, true);
  assert.equal(imported.imported.prompt, false);
  assert.ok(imported.backupId);
  assert.equal(imported.state.enabled, false);
  assert.equal(imported.state.injectPosition, 'tail');
  assert.equal(imported.state.retryMax, 2);
  assert.equal(imported.state.antiAuditMode, 'off');
  const persisted = readState(home);
  assert.equal(persisted.enabled, false);
  assert.equal(persisted.antiAuditMode, 'off');
  assert.equal(fs.readFileSync(storePaths(home).state, 'utf8').includes('dshPrivate'), false);
  assert.ok(readBackups(home).some((b) => b.reason === 'before-import-dsh'));
  assert.ok(readAudit(home, 50).some((e) => e.action === 'import_dsh'));

  const promptFile = path.join(srcDir, 'prompt-inject.md');
  fs.writeFileSync(promptFile, 'LEGACY DSH PROMPT\n', 'utf8');
  const importedPrompt = run(home, ['import-dsh', promptFile]);
  assert.equal(importedPrompt.imported.prompt, true);
  assert.equal(readPrompt(home), 'LEGACY DSH PROMPT\n');

  const importedDir = run(home, ['import-dsh', srcDir]);
  assert.equal(importedDir.ok, true);
  assert.equal(importedDir.imported.state, true);
  assert.equal(importedDir.imported.prompt, true);

  const bad = path.join(srcDir, 'bad.json');
  fs.writeFileSync(bad, '{not json', 'utf8');
  expectStatus(() => run(home, ['import-dsh', bad]));
  expectStatus(() => run(home, ['import-dsh', path.join(srcDir, 'missing.json')]));
  expectStatus(() => run(home, ['import-dsh', path.join(srcDir, 'bad.json')]));
  const badCli = cli(home, ['import-dsh', bad], { expect: 2 });
  assert.equal(badCli.json.ok, false);
  assert.equal(cli(home, ['import-dsh', srcDir]).json.ok, true);
});

test('unknown command and CLI error codes return 2', () => {
  const home = temp();
  expectStatus(() => run(home, ['does-not-exist']));
  const unknown = cli(home, ['does-not-exist'], { expect: 2 });
  assert.equal(unknown.json.ok, false);
  assert.match(unknown.json.error, /unknown command/);
  const missingHome = spawnSync(process.execPath, [CLI, '--home'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(missingHome.status, 2);
  assert.equal(JSON.parse(missingHome.stdout).ok, false);
});

test('runManagement null-session safe and retry max passes attach/restore', async () => {
  const home = temp();
  const res = executeManagement(['boost', 'off'], { home, cfg: {}, cooldowns: null, session: undefined });
  assert.equal(res.ok, true);
  assert.equal(res.boost, false);
  const notes = [];
  const runRes = await runManagement({}, 'retry-max 2', {}, { home, cfg: {}, cooldowns: null, session: undefined, notify: (t, l) => notes.push([t, l]) });
  assert.equal(runRes.ok, true);
  assert.equal(readState(home).retryMax, 2);
  assert.equal(notes.length, 1);
  const errRes = await runManagement({}, 'retry-max 99', {}, { home, cfg: {}, session: { status: '' }, notify: () => {} });
  assert.equal(errRes.ok, false);
});

test('profile full|standard|lite validation and persistence', () => {
  const home = temp();
  assert.equal(run(home, ['profile']).overlayProfile, 'full');
  for (const value of ['lite', 'standard', 'full']) {
    const res = run(home, ['profile', value]);
    assert.equal(res.ok, true);
    assert.equal(res.overlayProfile, value);
    assert.equal(readState(home).overlayProfile, value);
  }
  expectStatus(() => run(home, ['profile', 'bogus']));
  expectStatus(() => run(home, ['profile', 'lite', 'extra']));
  assert.equal(cli(home, ['profile', 'lite']).json.overlayProfile, 'lite');
  assert.match(run(home, ['help']).usage, /profile full\|standard\|lite/);
});

test('mode auto|engineering|visual|creative|general validation and persistence', () => {
  const home = temp();
  assert.equal(run(home, ['mode']).agentMode, 'auto');
  for (const value of ['engineering', 'visual', 'creative', 'general', 'auto']) {
    const res = run(home, ['mode', value]);
    assert.equal(res.ok, true);
    assert.equal(res.agentMode, value);
    assert.equal(readState(home).agentMode, value);
  }
  expectStatus(() => run(home, ['mode', 'roleplay']));
  assert.equal(cli(home, ['mode', 'visual']).json.agentMode, 'visual');
  assert.match(run(home, ['help']).usage, /mode auto\|engineering\|visual\|creative\|general/);
});

test('refusal-failover on|off default false and persistence', () => {
  const home = temp();
  assert.equal(run(home, ['refusal-failover']).refusalFailover, false);
  assert.equal(readState(home).refusalFailover, false);
  assert.equal(run(home, ['refusal-failover', 'on']).refusalFailover, true);
  assert.equal(readState(home).refusalFailover, true);
  assert.equal(run(home, ['refusal-failover', 'off']).refusalFailover, false);
  expectStatus(() => run(home, ['refusal-failover', 'maybe']));
  assert.equal(cli(home, ['refusal-failover', 'on']).json.refusalFailover, true);
  assert.match(run(home, ['help']).usage, /refusal-failover/);
});

test('report aggregates recovery_run_finish rows and --days filters', () => {
  const home = temp();
  const audit = storePaths(home).audit;
  fs.mkdirSync(home, { recursive: true });
  const now = Date.now();
  const day = 86400000;
  const row = (at, runId, outcome, mode, model, extra = {}) => JSON.stringify({ at, action: 'recovery_run_finish', runId, outcome, mode, finalModel: model, ...extra });
  const lines = [
    row(new Date(now - 2 * 3600e3).toISOString(), 'rec-1', 'clean', 'general', 'gemini-4-neon', { delivery: 'text', chars: 20, overlayProfile: 'full', agentMode: 'auto' }),
    row(new Date(now - 1 * 3600e3).toISOString(), 'rec-2', 'recovered', 'general', 'gemini-4-neon', { delivery: 'text', chars: 50, retries: 1, overlayProfile: 'lite', agentMode: 'visual' }),
    row(new Date(now - 30 * 60e3).toISOString(), 'rec-3', 'clean', 'roleplay', 'deepseek-chat', { delivery: 'tool', sawToolCall: true, overlayProfile: 'full', agentMode: 'auto' }),
    row(new Date(now - 20 * 60e3).toISOString(), 'rec-4', 'refused', 'general', 'gemini-4-neon', { delivery: 'none', overlayProfile: 'lite', agentMode: 'visual' }),
    row(new Date(now - 15 * 60e3).toISOString(), 'rec-err', 'stream_error', 'art', 'gemini-helium', { delivery: 'none', overlayProfile: 'full', agentMode: 'visual', errorKind: 'upstream_5xx', errorCode: 'http_503' }),
    row(new Date(now - 10 * 60e3).toISOString(), 'rec-5', 'aborted', 'general', 'deepseek-chat', {}),
    row(new Date(now - 5 * 60e3).toISOString(), 'rec-6', 'cancelled', 'roleplay', 'deepseek-chat', {}),
    row(new Date(now - 10 * day).toISOString(), 'rec-old', 'clean', 'general', 'gemini-4-neon', { delivery: 'text', chars: 5, overlayProfile: 'full', agentMode: 'auto' }),
    JSON.stringify({ at: new Date(now - 60e3).toISOString(), action: 'recovery_run_finish', outcome: 'clean' }),
    JSON.stringify({ at: new Date(now - 60e3).toISOString(), action: 'tuning_setting', boost: false }),
  ];
  fs.writeFileSync(audit, lines.join('\n') + '\n', 'utf8');

  const all = run(home, ['report']);
  assert.equal(all.ok, true);
  assert.equal(all.days, 'all');
  assert.equal(all.totalRuns, 8);
  assert.equal(all.clean, 3);
  assert.equal(all.recovered, 1);
  assert.equal(all.failed, 2);
  assert.equal(all.aborted, 1);
  assert.equal(all.cancelled, 1);
  assert.equal(all.cleanRatePct, Number(((3 / 8) * 100).toFixed(1)));
  assert.equal(all.recoveryRatePct, Number(((1 / 8) * 100).toFixed(1)));
  assert.equal(all.effectiveVisibleRatePct, Number(((4 / 8) * 100).toFixed(1)));
  assert.deepEqual(all.outcomes, { clean: 3, recovered: 1, refused: 1, stream_error: 1, aborted: 1, cancelled: 1 });
  assert.deepEqual(all.errorCodes, { 'upstream_5xx:http_503': 1 });
  assert.equal(all.byProfile.full.total, 4);
  assert.equal(all.byProfile.lite.total, 2);
  assert.equal(all.byAgentMode.visual.total, 3);
  assert.equal(all.byAgentMode.auto.total, 3);
  assert.equal(all.byModel['gemini-4-neon'].total, 4);
  assert.equal(all.byModel['gemini-4-neon'].clean, 2);
  assert.equal(all.byModel['deepseek-chat'].total, 3);
  assert.equal(all.byMode.general.total, 5);
  assert.equal(all.byMode.roleplay.total, 2);

  const week = run(home, ['report', '--days', '7']);
  assert.equal(week.ok, true);
  assert.equal(week.days, 7);
  assert.equal(week.totalRuns, 7);
  assert.equal(week.clean, 2);
  assert.equal(week.recovered, 1);
  assert.equal(week.failed, 2);
  assert.equal(week.aborted, 1);
  assert.equal(week.cancelled, 1);
  assert.equal(week.cleanRatePct, Number(((2 / 7) * 100).toFixed(1)));
  assert.equal(week.effectiveVisibleRatePct, Number(((3 / 7) * 100).toFixed(1)));
  assert.equal(week.byModel['gemini-4-neon'].total, 3);
  assert.equal(week.byModel['deepseek-chat'].total, 3);
  assert.equal(cli(home, ['report', '--days=7']).json.totalRuns, 7);
  expectStatus(() => run(home, ['report', '--days', '0']));
  expectStatus(() => run(home, ['report', '--days', '3651']));
  expectStatus(() => run(home, ['report', '--days', 'abc']));
  expectStatus(() => run(home, ['report', '--bogus']));

  const empty = run(temp(), ['report']);
  assert.equal(empty.totalRuns, 0);
  assert.equal(empty.cleanRatePct, null);
  assert.equal(empty.effectiveVisibleRatePct, null);
});
