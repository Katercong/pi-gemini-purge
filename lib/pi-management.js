import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_NAME, VERSION, collectStatusSnapshot, createBackup, seedPrompt, writeState, readState, readPrompt, writePrompt, createProbe, clearProbe, readProbe, logAudit, readAudit, normalizeConfig, DEFAULT_PROMPT, evaluateSelfcheck, restoreBackup, validateBackup, pruneBackups, backupSummary, formatBytes, storePaths, piRoot, atomicWrite } from './core.js';
import { checkForUpdates, applyUpdate } from './updater.js';

const BOOL = { boost: 'boost', retry: 'refusalRetry', suppress: 'suppressOtherPurge', 'empty-retry': 'emptyRetry', failover: 'rateLimitFailover', 'thinking-steering': 'thinkingSteering', 'refusal-failover': 'refusalFailover', 'auto-update-check': 'autoUpdateCheck' };
const NUMBER = { 'retry-max': ['retryMax', 0, 4], 'continue-max': ['maxContinuations', 0, 2], 'min-tokens': ['minMaxTokens', 0, 65536] };
const ENUM = { 'clean-context': ['roleplayCleanContext', ['off', 'on_retry', 'always']], rescue: ['plainTextRescue', ['off', 'on_retry']], reframe: ['requestReframe', ['off', 'on_retry', 'on_blocked']], 'history-policy': ['historyPolicy', ['keep', 'quarantine_refusals', 'narrow_on_retry']], 'roleplay-preflight': ['roleplayPreflight', ['off', 'on']], 'reasoning-salvage': ['reasoningSalvage', ['off', 'roleplay_only']], 'transport-continuation': ['transportContinuation', ['off', 'roleplay_only']], profile: ['overlayProfile', ['full', 'standard', 'lite']], mode: ['agentMode', ['auto', 'engineering', 'visual', 'creative', 'general']] };
const PI_STATE_KEYS = new Set(['enabled', 'boost', 'injectPosition', 'refusalRetry', 'retryMax', 'maxContinuations', 'minMaxTokens', 'suppressOtherPurge', 'antiAuditMode', 'emptyRetry', 'rateLimitFailover', 'roleplayCleanContext', 'thinkingSteering', 'plainTextRescue', 'requestReframe', 'historyPolicy', 'roleplayPreflight', 'reasoningSalvage', 'transportContinuation', 'overlayProfile', 'agentMode', 'refusalFailover', 'autoUpdateCheck', 'appliedAt']);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function executeManagement(argv, { home, cfg, cooldowns, session, attach, restore } = {}) {
  const [command = 'status', ...args] = argv; const sub = (args[0] || '').toLowerCase();
  const paths = storePaths(home); const state = () => readState(home);
  const fail = (text, status = 400) => { throw Object.assign(new Error(text), { status }); };
  const applyState = (patch, action) => { const value = writeState(patch, home); logAudit(home, action || 'tuning_setting', { ...patch }); if (session) session.status = `${PACKAGE_NAME} ${value.enabled ? 'on' : 'off'}`; return value; };
  const need = (ok, text) => { if (!ok) fail(text); };
  if (command === 'status' || command === 'selfcheck') {
    const snap = collectStatusSnapshot(home, ROOT);
    const check = evaluateSelfcheck(home, ROOT, { snapshot: snap, config: cfg });
    return { ok: !check.broken, package: PACKAGE_NAME, version: VERSION, home, state: snap.state, prompt: { exists: snap.prompt.exists, isDefault: snap.prompt.text.trim() === DEFAULT_PROMPT.trim(), bytes: snap.prompt.bytes }, backups: { count: snap.backups.count, bytes: snap.backups.bytes }, probe: snap.probe, routing: normalizeConfig(cfg), cooldowns: cooldowns?.snapshot?.() || [], lastAssembly: snap.lastAssembly, layers: check.layers, overall: check.overall };
  }
  if (command === 'version' || command === '--version') return { ok: true, package: PACKAGE_NAME, version: VERSION };
  if (command === 'help' || command === '--help') return { ok: true, package: PACKAGE_NAME, version: VERSION, usage: 'status | apply | revert | boost|retry|suppress|empty-retry|failover|thinking-steering|refusal-failover|auto-update-check on|off | retry-max|continue-max|min-tokens <N|off> | inject head|tail|both | profile full|standard|lite | mode auto|engineering|visual|creative|general | clean-context|rescue|reframe|history-policy|roleplay-preflight|reasoning-salvage|transport-continuation <value> | prompt show|path|set <file>|reset | probe new|status|clear | backup | backups | rollback <id> [--with-prompt] | prune --keep N | audit [--limit N] | report [--days N] | clear-cooldowns | import-dsh <file|dir> | setup-webui [--scope global|project] [--cwd <dir>] [--remove] [--dry-run] | check-update [--force] | update [check|apply]' };
  if (command === 'apply' || command === 'enable') { const backup = createBackup(home, 'before-apply'); const seeded = seedPrompt(home); const value = applyState({ enabled: true, appliedAt: new Date().toISOString() }, 'apply'); return { ok: true, state: value, backupId: backup.id, prompt: seeded.action, hint: '在 Pi 中重新加载后生效；无需重启浏览器或 DSH。' }; }
  if (command === 'revert' || command === 'disable') { const backup = createBackup(home, 'before-revert'); const value = applyState({ enabled: false }, 'revert'); return { ok: true, state: value, backupId: backup.id, hint: '已保留提示词、参数和备份。' }; }
  if (command === 'retry' && sub === 'max') return executeManagement(['retry-max', ...args.slice(1)], { home, cfg, cooldowns, session, attach, restore });
  if (BOOL[command]) { need(args.length <= 1, `${command} on|off|status`); if (!sub || sub === 'status') return { ok: true, [BOOL[command]]: state()[BOOL[command]] }; need(['on', 'off'].includes(sub), `${command} on|off|status`); return { ok: true, [BOOL[command]]: applyState({ [BOOL[command]]: sub === 'on' })[BOOL[command]] }; }
  if (command === 'inject') { need(!sub || sub === 'status' || ['head', 'tail', 'both'].includes(sub), 'inject head|tail|both|status'); return { ok: true, injectPosition: sub && sub !== 'status' ? applyState({ injectPosition: sub }).injectPosition : state().injectPosition }; }
  if (NUMBER[command]) {
    const [key, min, max] = NUMBER[command];
    need(args.length <= 1, `${command} [<${min}-${max}>|off|status]`);
    if (!sub || sub === 'status') return { ok: true, [key]: state()[key] };
    const isOff = sub === 'off';
    const value = isOff ? 0 : Number(sub);
    need(isOff || (/^\d+$/.test(sub) && Number.isInteger(value) && value >= min && value <= max), `${command}: integer ${min}-${max} or off required`);
    return { ok: true, [key]: applyState({ [key]: value })[key] };
  }
  if (ENUM[command]) { const [key, allowed] = ENUM[command]; need(args.length <= 1 && (!sub || sub === 'status' || allowed.includes(sub)), `${command} ${allowed.join('|')}|status`); return { ok: true, [key]: sub && sub !== 'status' ? applyState({ [key]: sub })[key] : state()[key] }; }
  if (command === 'anti-audit') { need(!sub || sub === 'status' || sub === 'off', 'native models only; anti-audit mode is off'); return { ok: true, antiAuditMode: 'off' }; }
  if (command === 'clear-cooldowns') { const cleared = cooldowns?.clear?.() || 0; logAudit(home, 'cooldowns_cleared', { cleared }); return { ok: true, cleared }; }
  if (command === 'probe') { need(!sub || ['new', 'create', 'status', 'clear'].includes(sub), 'probe new|status|clear'); if (sub === 'new' || sub === 'create') return { ok: true, ...createProbe(home) }; if (sub === 'clear') { clearProbe(home); logAudit(home, 'probe_clear'); return { ok: true, cleared: true }; } const probe = readProbe(home); return { ok: true, active: Boolean(probe), probe }; }
  if (command === 'prompt') {
    need(!sub || ['show', 'path', 'set', 'reset'].includes(sub), 'prompt show|path|set <file>|reset');
    if (sub === 'path') return { ok: true, path: paths.prompt };
    if (!sub || sub === 'show') { const text = readPrompt(home); const exists = fs.existsSync(paths.prompt); return { ok: true, text, exists, isDefault: text.trim() === DEFAULT_PROMPT.trim(), bytes: Buffer.byteLength(text, 'utf8') }; }
    if (sub === 'set') {
      const file = args[1];
      need(file && file !== '--', 'prompt set <file>');
      const resolved = path.resolve(file);
      let stat;
      try { stat = fs.statSync(resolved); } catch { fail(`prompt set: file not found: ${file}`); }
      need(stat.isFile(), `prompt set: not a regular file: ${file}`);
      need(stat.size <= 512 * 1024, `prompt set: file exceeds the 512 KiB limit: ${file}`);
      let text;
      try { text = fs.readFileSync(resolved, 'utf8'); } catch (error) { fail(`prompt set: cannot read ${file}: ${error.code || error.message}`); }
      const backup = createBackup(home, 'before-prompt-set');
      writePrompt(text, home);
      logAudit(home, 'prompt_set', { backupId: backup.id });
      return { ok: true, backupId: backup.id, bytes: Buffer.byteLength(text, 'utf8') };
    }
    const backup = createBackup(home, 'before-prompt-reset');
    writePrompt(`${DEFAULT_PROMPT}\n`, home);
    logAudit(home, 'prompt_reset', { backupId: backup.id });
    return { ok: true, backupId: backup.id };
  }
  if (command === 'backup') return { ok: true, backup: (({ dir, ...v }) => v)(createBackup(home, args.join(' ').slice(0, 120) || 'manual')) };
  if (command === 'backups' || command === 'usage') { const value = backupSummary(home); return { ok: true, ...value, human: formatBytes(value.bytes) }; }
  if (command === 'rollback') {
    let id = ''; let withPrompt = false;
    for (const arg of args) {
      if (arg === '--with-prompt') { withPrompt = true; continue; }
      need(!id && !arg.startsWith('-'), 'rollback <id> [--with-prompt]');
      id = arg;
    }
    validateBackup(home, id, { withPrompt });
    const safety = createBackup(home, `before-rollback:${id}`);
    const value = restoreBackup(home, id, { withPrompt });
    logAudit(home, 'rollback', { backupId: id, safetyBackupId: safety.id, withPrompt });
    return { ok: true, ...value, safetyBackupId: safety.id };
  }
  if (command === 'prune') {
    let keep = 10;
    need(args.length > 0, 'prune --keep N');
    for (let i = 0; i < args.length; i += 1) {
      const raw = args[i] === '--keep' ? args[++i] : (args[i].startsWith('--keep=') ? args[i].slice(7) : null);
      need(raw !== null && raw !== undefined && /^\d+$/.test(raw) && Number(raw) >= 1, 'prune --keep N');
      keep = Number(raw);
    }
    return { ok: true, ...pruneBackups(home, keep) };
  }
  if (command === 'audit') {
    let limit = 20;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      let raw;
      if (arg === '--limit') raw = args[++i];
      else if (arg.startsWith('--limit=')) raw = arg.slice('--limit='.length);
      else fail('audit [--limit N]');
      need(raw !== undefined && raw !== null && /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 500, 'audit --limit: integer 1-500 required');
      limit = Number(raw);
    }
    return { ok: true, limit, entries: JSON.parse(JSON.stringify(readAudit(home, limit))) };
  }
  if (command === 'report') {
    let days = 0;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      let raw;
      if (arg === '--days') raw = args[++i];
      else if (arg.startsWith('--days=')) raw = arg.slice('--days='.length);
      else fail('report [--days N]');
      need(raw !== undefined && raw !== null && /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 3650, 'report --days: integer 1-3650 required');
      days = Number(raw);
    }
    const since = days > 0 ? Date.now() - days * 86400000 : 0;
    const rows = readAudit(home, 100000).filter((row) => row?.action === 'recovery_run_finish' && typeof row.runId === 'string' && row.runId.length > 0);
    const runs = rows.filter((row) => { const at = Date.parse(row.at || ''); return Number.isFinite(at) && at >= since; });
    const FAILED = new Set(['refused', 'partial_refused', 'empty_after_retry', 'empty_output', 'empty_thinking_exhausted', 'stream_error', 'retry_error']);
    const bucket = () => ({ total: 0, clean: 0, recovered: 0, failed: 0, aborted: 0, cancelled: 0 });
    const byModel = {}; const byMode = {}; const byProfile = {}; const byAgentMode = {}; const outcomes = {}; const errorCodes = {}; const summary = bucket();
    for (const run of runs) {
      const outcome = String(run.outcome || 'incomplete');
      outcomes[outcome] = (outcomes[outcome] || 0) + 1;
      if (outcome === 'stream_error' || outcome === 'retry_error') {
        const errKey = run.errorKind && run.errorCode && run.errorKind !== run.errorCode
          ? `${run.errorKind}:${run.errorCode}`
          : String(run.errorCode || run.errorKind || 'legacy_unclassified');
        errorCodes[errKey] = (errorCodes[errKey] || 0) + 1;
      }
      const mode = String(run.mode || 'unknown');
      const model = String(run.finalModel || run.startModel || run.requestedModel || 'unknown');
      const profile = String(run.overlayProfile || 'unknown');
      const agentMode = String(run.agentMode || 'unknown');
      byMode[mode] ||= bucket(); byModel[model] ||= bucket(); byProfile[profile] ||= bucket(); byAgentMode[agentMode] ||= bucket();
      for (const b of [summary, byMode[mode], byModel[model], byProfile[profile], byAgentMode[agentMode]]) {
        b.total += 1;
        if (outcome === 'clean') b.clean += 1;
        else if (outcome === 'recovered') b.recovered += 1;
        else if (FAILED.has(outcome)) b.failed += 1;
        else if (outcome === 'aborted') b.aborted += 1;
        else if (outcome === 'cancelled') b.cancelled += 1;
      }
    }
    const pct = (n) => (summary.total ? Number(((n / summary.total) * 100).toFixed(1)) : null);
    return { ok: true, days: days || 'all', totalRuns: summary.total, clean: summary.clean, recovered: summary.recovered, failed: summary.failed, aborted: summary.aborted, cancelled: summary.cancelled, cleanRatePct: pct(summary.clean), recoveryRatePct: pct(summary.recovered), effectiveVisibleRatePct: pct(summary.clean + summary.recovered), byModel, byMode, byProfile, byAgentMode, outcomes, errorCodes };
  }
  if (command === 'import-dsh') {
    need(args.length === 1 && !args[0].startsWith('-'), 'import-dsh <file|dir>');
    const source = path.resolve(args[0]);
    let stat;
    try { stat = fs.statSync(source); } catch { fail(`import-dsh: path not found: ${args[0]}`); }
    const backup = createBackup(home, 'before-import-dsh');
    const imported = { state: false, prompt: false };
    const details = { source, backupId: backup.id };
    if (stat.isDirectory()) {
      const stateFile = path.join(source, 'state.json');
      const promptFile = path.join(source, 'prompt-inject.md');
      need(fs.existsSync(stateFile) || fs.existsSync(promptFile), `import-dsh: directory has no state.json or prompt-inject.md: ${args[0]}`);
      if (fs.existsSync(stateFile)) { importStateFile(stateFile, home, fail); imported.state = true; }
      if (fs.existsSync(promptFile)) { importPromptFile(promptFile, home, fail); imported.prompt = true; }
    } else if (stat.isFile()) {
      const lower = source.toLowerCase();
      if (lower.endsWith('.json')) { importStateFile(source, home, fail); imported.state = true; }
      else if (lower.endsWith('.md')) { importPromptFile(source, home, fail); imported.prompt = true; }
      else fail(`import-dsh: unsupported file type (expected .json, .md, or a directory): ${args[0]}`);
    } else fail(`import-dsh: not a regular file or directory: ${args[0]}`);
    logAudit(home, 'import_dsh', { ...details, imported });
    return { ok: true, backupId: backup.id, imported, state: readState(home) };
  }
  if (command === 'setup-webui') {
    let scope = 'global';
    let cwd = '';
    let remove = false;
    let dryRun = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--scope') {
        const value = (args[++i] || '').toLowerCase();
        need(value === 'global' || value === 'project', 'setup-webui: --scope must be global or project');
        scope = value;
      } else if (arg.startsWith('--scope=')) {
        const value = arg.slice('--scope='.length).toLowerCase();
        need(value === 'global' || value === 'project', 'setup-webui: --scope must be global or project');
        scope = value;
      } else if (arg === '--cwd') {
        const value = args[++i];
        need(value && !value.startsWith('--'), 'setup-webui: --cwd requires a directory path');
        cwd = value;
      } else if (arg.startsWith('--cwd=')) {
        const value = arg.slice('--cwd='.length);
        need(value, 'setup-webui: --cwd requires a directory path');
        cwd = value;
      } else if (arg === '--remove' || arg === '--uninstall') {
        remove = true;
      } else if (arg === '--dry-run') {
        dryRun = true;
      } else {
        fail('setup-webui [--scope global|project] [--cwd <dir>] [--remove] [--dry-run]');
      }
    }
    const mcpServerName = 'gemini-purge-panel';
    const baseDir = scope === 'project' ? path.join(path.resolve(cwd || process.cwd()), '.pi') : piRoot();
    const mcpFile = path.join(baseDir, 'mcp.json');
    const serverEntry = path.join(ROOT, 'lib', 'webui-mcp-server.js');
    if (!remove) {
      need(fs.existsSync(serverEntry), `setup-webui: missing MCP server script: ${serverEntry}`);
      need(fs.existsSync(path.join(ROOT, 'pi-webui.json')), `setup-webui: missing pi-webui.json in ${ROOT}`);
      need(fs.existsSync(path.join(ROOT, 'webui', 'panel.html')), `setup-webui: missing webui/panel.html in ${ROOT}`);
    }
    let config = {};
    let existed = false;
    if (fs.existsSync(mcpFile)) {
      existed = true;
      let raw;
      try { raw = fs.readFileSync(mcpFile, 'utf8'); } catch (error) { fail(`setup-webui: cannot read ${mcpFile}: ${error.code || error.message}`); }
      let parsed;
      try { parsed = JSON.parse(raw); } catch (error) { fail(`setup-webui: invalid JSON in ${mcpFile}: ${error.message}`); }
      need(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `setup-webui: ${mcpFile} must be a JSON object`);
      config = { ...parsed };
    }
    const existingServers = config.mcpServers;
    if (existingServers !== undefined) {
      need(existingServers && typeof existingServers === 'object' && !Array.isArray(existingServers), `setup-webui: mcpServers in ${mcpFile} must be a JSON object`);
    }
    const mcpServers = { ...(existingServers || {}) };
    if (remove) {
      const removed = Object.prototype.hasOwnProperty.call(mcpServers, mcpServerName);
      delete mcpServers[mcpServerName];
      config.mcpServers = mcpServers;
      if (!dryRun && removed) {
        atomicWrite(mcpFile, `${JSON.stringify(config, null, 2)}\n`);
        logAudit(home, 'setup_webui', { action: 'remove', scope, mcpFile, serverName: mcpServerName });
      }
      return { ok: true, action: 'remove', scope, mcpFile, serverName: mcpServerName, removed, dryRun, existed };
    }
    const entry = { command: process.execPath, args: [serverEntry], enabled: true };
    const previous = mcpServers[mcpServerName];
    const changed = JSON.stringify(previous) !== JSON.stringify(entry);
    mcpServers[mcpServerName] = entry;
    config.mcpServers = mcpServers;
    if (!dryRun && (changed || !existed)) {
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      atomicWrite(mcpFile, `${JSON.stringify(config, null, 2)}\n`);
      logAudit(home, 'setup_webui', { action: 'install', scope, mcpFile, serverName: mcpServerName, command: entry.command, args: entry.args });
    }
    const hint = scope === 'project'
      ? '已写入项目级 mcp.json。刷新 pi-codex-webui 页面后，在左上侧栏点击「Gemini Purge」并在提示中信任当前项目即可打开。'
      : '已写入全局 mcp.json。刷新 pi-codex-webui 页面即可在左上侧栏「定时任务」下方看到「Gemini Purge」入口。';
    return { ok: true, action: 'install', scope, mcpFile, serverName: mcpServerName, entry, changed: changed || !existed, dryRun, hint };
  }
  fail(`unknown command: ${command}`);
}

function importStateFile(file, home, fail) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (error) { fail(`import-dsh: cannot read ${file}: ${error.code || error.message}`); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) { fail(`import-dsh: invalid JSON in ${file}: ${error.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(`import-dsh: state JSON must be an object: ${file}`);
  const patch = {};
  for (const key of PI_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) patch[key] = parsed[key];
  }
  patch.antiAuditMode = 'off';
  writeState(patch, home);
}

function importPromptFile(file, home, fail) {
  let stat;
  try { stat = fs.statSync(file); } catch (error) { fail(`import-dsh: cannot stat ${file}: ${error.code || error.message}`); }
  if (!stat.isFile()) fail(`import-dsh: not a regular file: ${file}`);
  if (stat.size > 512 * 1024) fail(`import-dsh: prompt exceeds the 512 KiB limit: ${file}`);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { fail(`import-dsh: cannot read ${file}: ${error.code || error.message}`); }
  try { writePrompt(text, home); } catch (error) { fail(`import-dsh: ${error.message}`); }
}

export async function executeManagementAsync(argv, env = {}) {
  const [command = 'status', ...args] = argv;
  const sub = (args[0] || '').toLowerCase();
  if (command === 'check-update' || (command === 'update' && sub === 'check')) {
    const force = args.includes('--force') || args.includes('-f') || command === 'check-update';
    return checkForUpdates({ root: ROOT, home: env.home, force });
  }
  if (command === 'update') {
    if (sub && sub !== 'apply' && sub !== '--apply') {
      throw Object.assign(new Error('update [check|apply]'), { status: 400 });
    }
    return applyUpdate({ root: ROOT, home: env.home });
  }
  return executeManagement(argv, env);
}

export async function runManagement(pi, args, ctx, env) {
  try {
    const result = await executeManagementAsync(String(args || '').trim().split(/\s+/).filter(Boolean), env);
    if (env.session && (result.state || env.cfg)) { env.session.status = `${PACKAGE_NAME} ${readState(env.home).enabled ? 'on' : 'off'}`; }
    env.notify(result.hint || result.error || (result.ok ? `${PACKAGE_NAME}：操作完成` : `${PACKAGE_NAME}：操作失败`), result.ok ? 'info' : 'error');
    return result;
  } catch (error) {
    env.notify(`${PACKAGE_NAME}：${error.message}`, 'error');
    return { ok: false, error: error.message, ...(error.status ? { status: error.status } : {}) };
  }
}
