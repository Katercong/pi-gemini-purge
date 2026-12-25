#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANTI_AUDIT_MODES,
  CLEAN_CONTEXT_MODES,
  DEFAULT_PROMPT,
  HISTORY_POLICIES,
  INJECT_POSITIONS,
  PACKAGE_NAME,
  PLAIN_TEXT_RESCUE_MODES,
  REASONING_SALVAGE_MODES,
  REQUEST_REFRAME_MODES,
  ROLEPLAY_PREFLIGHT_MODES,
  TRANSPORT_CONTINUATION_MODES,
  VERSION,
  backupSummary,
  clearProbe,
  collectStatusSnapshot,
  createBackup,
  createProbe,
  dataHome,
  ensureHome,
  evaluateSelfcheck,
  formatBytes,
  logAudit,
  normalizeConfig,
  pruneBackups,
  readAudit,
  readProbe,
  readPrompt,
  readState,
  restoreBackup,
  seedPrompt,
  storePaths,
  validateBackup,
  writePrompt,
  writeState,
} from "../lib/core.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const options = {}; const argv = [];
for (let i = 0; i < process.argv.slice(2).length; i += 1) {
  const arg = process.argv.slice(2)[i];
  if (arg === '--home') { if (!process.argv[2 + i + 1]) throw new Error('--home requires a path'); options.home = process.argv[2 + i + 1]; i += 1; }
  else if (arg.startsWith('--home=')) options.home = arg.slice('--home='.length);
  else argv.push(arg);
}
async function runCli(args) {
  const { executeManagement } = await import('../lib/pi-management.js');
  const result = executeManagement(args, { home: options.home || dataHome(), cfg: normalizeConfig({}), cooldowns: null, session: {}, attach() {}, restore() {} });
  if (args[0] === 'help' || args[0] === '--help' || args[0] === '-h') { process.stdout.write(`${result.usage}\n`); return; }
  if (args[0] === 'version' || args[0] === '--version' || args[0] === '-v') { process.stdout.write(JSON.stringify(result) + '\n'); return; }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n'); if (result.ok === false) process.exitCode = 2;
}
function canonicalFile(file) {
  try { return fs.realpathSync(file); }
  catch { return path.resolve(file); }
}

const invokedFile = process.argv[1] ? canonicalFile(process.argv[1]).toLowerCase() : "";
const moduleFile = canonicalFile(fileURLToPath(import.meta.url)).toLowerCase();
if (invokedFile && invokedFile === moduleFile) {
  runCli(argv).catch((error) => { process.stdout.write(JSON.stringify({ ok: false, error: String(error.message || error) }) + '\n'); process.exitCode = 2; });
}