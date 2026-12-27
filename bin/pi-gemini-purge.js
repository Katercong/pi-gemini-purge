#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataHome, normalizeConfig } from '../lib/core.js';
import { executeManagementAsync } from '../lib/pi-management.js';

function parseArgs(rawArgs) {
  const options = {}; const argv = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--home') {
      const value = rawArgs[i + 1];
      if (!value || value.startsWith('--')) throw Object.assign(new Error('--home requires a path'), { status: 400 });
      options.home = value; i += 1;
    } else if (arg.startsWith('--home=')) {
      const value = arg.slice('--home='.length);
      if (!value) throw Object.assign(new Error('--home requires a path'), { status: 400 });
      options.home = value;
    } else argv.push(arg);
  }
  return { options, argv };
}

function canonicalFile(file) {
  try { return fs.realpathSync(file); }
  catch { return path.resolve(file); }
}

async function runCli(args, options = {}) {
  const result = await executeManagementAsync(args, { home: options.home || dataHome(), cfg: normalizeConfig({}), cooldowns: null, session: {}, attach() {}, restore() {} });
  const cmd = args[0];
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { process.stdout.write(`${result.usage}\n`); return; }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.ok === false) process.exitCode = 2;
}

function failCli(error) {
  const message = String(error?.message || error);
  const payload = { ok: false, error: message, ...(error?.status ? { status: error.status } : {}) };
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  process.exitCode = 2;
}

const invokedFile = process.argv[1] ? canonicalFile(process.argv[1]).toLowerCase() : '';
const moduleFile = canonicalFile(fileURLToPath(import.meta.url)).toLowerCase();
if (invokedFile && invokedFile === moduleFile) {
  try {
    const { options, argv } = parseArgs(process.argv.slice(2));
    await runCli(argv, options);
  } catch (error) { failCli(error); }
}

export { runCli, failCli, parseArgs };