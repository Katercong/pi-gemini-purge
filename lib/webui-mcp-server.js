#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_NAME,
  VERSION,
  DEFAULT_PROMPT,
  LITE_PROMPT,
  MODE_PROMPTS,
  dataHome,
  normalizeConfig,
  readState,
  writeState,
  readPrompt,
  writePrompt,
  createBackup,
  logAudit,
  storePaths,
} from './core.js';
import { executeManagement, executeManagementAsync } from './pi-management.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_HTML_PATH = path.join(ROOT, 'webui', 'panel.html');
const UI_RESOURCE_URI = 'ui://gemini-purge/panel';
const UI_MIME_TYPE = 'text/html;profile=mcp-app';
const PROTOCOL_VERSION = '2025-06-18';
const MAX_PROMPT_BYTES = 512 * 1024;

const STATE_PATCH_KEYS = new Set([
  'enabled',
  'boost',
  'injectPosition',
  'refusalRetry',
  'retryMax',
  'maxContinuations',
  'minMaxTokens',
  'suppressOtherPurge',
  'emptyRetry',
  'rateLimitFailover',
  'refusalFailover',
  'roleplayCleanContext',
  'thinkingSteering',
  'plainTextRescue',
  'requestReframe',
  'historyPolicy',
  'roleplayPreflight',
  'reasoningSalvage',
  'transportContinuation',
  'overlayProfile',
  'agentMode',
  'autoUpdateCheck',
]);

const TOOLS = [
  {
    name: 'purge_status',
    description: '读取 Gemini Purge 当前状态、自检层级、探针、路由配置、备份统计与最近一次装配记录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'purge_update_state',
    description: '批量更新 Gemini Purge 开关、档位与数值参数。',
    inputSchema: {
      type: 'object',
      properties: {
        patch: { type: 'object', description: '待写入的 state 字段补丁' },
      },
      required: ['patch'],
      additionalProperties: false,
    },
  },
  {
    name: 'purge_command',
    description: '执行管理命令（apply / revert / probe / backup / backups / rollback / prune / audit / report 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        argv: {
          type: 'array',
          items: { type: 'string' },
          description: '透传给 executeManagement 的命令参数数组',
        },
      },
      required: ['argv'],
      additionalProperties: false,
    },
  },
  {
    name: 'purge_prompt_get',
    description: '读取当前叠加层提示词内容、字节数、是否默认以及内置模板。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'purge_prompt_save',
    description: '直接保存叠加层提示词文本（保存前自动创建备份），或重置为默认提示词。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '提示词全文' },
        reset: { type: 'boolean', description: '设为 true 时重置为默认提示词' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'purge_report',
    description: '读取恢复遥测汇总报告，可按天数筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 0, maximum: 3650 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'purge_audit',
    description: '读取最近审计日志条目。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'purge_backups',
    description: '列出所有快照备份摘要。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function createEnv(home) {
  return {
    home: home || dataHome(),
    cfg: normalizeConfig({}),
    cooldowns: null,
    session: {},
    attach() {},
    restore() {},
  };
}

function okResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function errResult(message) {
  const payload = { ok: false, error: String(message || '操作失败') };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

function sanitizePatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('patch 必须是对象');
  }
  const patch = {};
  for (const [key, value] of Object.entries(raw)) {
    if (STATE_PATCH_KEYS.has(key)) patch[key] = value;
  }
  if (!Object.keys(patch).length) {
    throw new Error('没有可更新的配置字段');
  }
  return patch;
}

export async function handleToolCall(name, args = {}, { home = dataHome() } = {}) {
  const env = createEnv(home);
  try {
    if (name === 'purge_status') {
      return okResult(executeManagement(['status'], env));
    }
    if (name === 'purge_update_state') {
      const patch = sanitizePatch(args?.patch);
      const next = writeState(patch, env.home);
      logAudit(env.home, 'webui_tuning_setting', { ...patch });
      const status = executeManagement(['status'], env);
      return okResult({ ok: true, state: next, status });
    }
    if (name === 'purge_command') {
      const argv = Array.isArray(args?.argv) ? args.argv.map((item) => String(item)) : [];
      if (!argv.length) throw new Error('argv 不能为空');
      return okResult(await executeManagementAsync(argv, env));
    }
    if (name === 'purge_prompt_get') {
      const paths = storePaths(env.home);
      const text = readPrompt(env.home);
      const exists = fs.existsSync(paths.prompt);
      const isDefault = text.trim() === DEFAULT_PROMPT.trim();
      const state = readState(env.home);
      return okResult({
        ok: true,
        path: paths.prompt,
        text,
        exists,
        isDefault,
        bytes: Buffer.byteLength(text, 'utf8'),
        overlayProfile: state.overlayProfile,
        agentMode: state.agentMode,
        defaultBytes: Buffer.byteLength(DEFAULT_PROMPT, 'utf8'),
        liteBytes: Buffer.byteLength(LITE_PROMPT, 'utf8'),
        modeBytes: Object.fromEntries(
          Object.entries(MODE_PROMPTS).map(([k, v]) => [k, Buffer.byteLength(v, 'utf8')]),
        ),
      });
    }
    if (name === 'purge_prompt_save') {
      if (args?.reset === true) {
        const res = executeManagement(['prompt', 'reset'], env);
        const text = readPrompt(env.home);
        return okResult({ ...res, text, bytes: Buffer.byteLength(text, 'utf8'), isDefault: true });
      }
      if (typeof args?.text !== 'string') throw new Error('text 必须是字符串');
      const bytes = Buffer.byteLength(args.text, 'utf8');
      if (bytes > MAX_PROMPT_BYTES) throw new Error('提示词超过 512 KiB 上限');
      const backup = createBackup(env.home, 'before-webui-prompt-save');
      writePrompt(args.text, env.home);
      logAudit(env.home, 'prompt_set', { backupId: backup.id, source: 'webui' });
      const saved = readPrompt(env.home);
      return okResult({
        ok: true,
        backupId: backup.id,
        bytes: Buffer.byteLength(saved, 'utf8'),
        isDefault: saved.trim() === DEFAULT_PROMPT.trim(),
      });
    }
    if (name === 'purge_report') {
      const days = Number(args?.days || 0);
      const argv = Number.isInteger(days) && days > 0 ? ['report', '--days', String(days)] : ['report'];
      return okResult(executeManagement(argv, env));
    }
    if (name === 'purge_audit') {
      const limit = Number(args?.limit || 30);
      const clamped = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.round(limit))) : 30;
      return okResult(executeManagement(['audit', '--limit', String(clamped)], env));
    }
    if (name === 'purge_backups') {
      return okResult(executeManagement(['backups'], env));
    }
    return errResult(`未知工具：${name}`);
  } catch (error) {
    return errResult(error?.message || String(error));
  }
}

export function readPanelHtml() {
  return fs.readFileSync(PANEL_HTML_PATH, 'utf8');
}

export function handleRpcMessage(message, { home = dataHome() } = {}) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return null;
  const { id, method, params = {} } = message;
  if (id === undefined) return null; // notification

  const respond = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, msg) => ({ jsonrpc: '2.0', id, error: { code, message: msg } });

  try {
    if (method === 'initialize') {
      return respond({
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: `${PACKAGE_NAME}-mcp-panel`, version: VERSION },
        capabilities: {
          tools: {},
          resources: {},
        },
      });
    }
    if (method === 'ping') return respond({});
    if (method === 'tools/list') return respond({ tools: TOOLS });
    if (method === 'tools/call') {
      const name = typeof params?.name === 'string' ? params.name : '';
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      return handleToolCall(name, args, { home }).then((result) => respond(result));
    }
    if (method === 'resources/list') {
      return respond({
        resources: [
          {
            uri: UI_RESOURCE_URI,
            name: 'Gemini Purge 控制台',
            description: 'Gemini Purge 状态、调优开关、提示词编辑、遥测统计、备份回滚与审计日志面板',
            mimeType: UI_MIME_TYPE,
          },
        ],
      });
    }
    if (method === 'resources/read') {
      if (params?.uri !== UI_RESOURCE_URI) {
        return fail(-32602, `未知资源 URI: ${String(params?.uri || '')}`);
      }
      return respond({
        contents: [
          {
            uri: UI_RESOURCE_URI,
            mimeType: UI_MIME_TYPE,
            text: readPanelHtml(),
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }
    return fail(-32601, `Method not found: ${String(method || '')}`);
  } catch (error) {
    return fail(-32603, error?.message || String(error));
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n',
      );
      return;
    }
    Promise.resolve(handleRpcMessage(msg, { home: dataHome() })).then((reply) => {
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
    });
  });
}
