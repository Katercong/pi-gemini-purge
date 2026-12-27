import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleRpcMessage, handleToolCall, readPanelHtml } from '../lib/webui-mcp-server.js';
import { executeManagement } from '../lib/pi-management.js';

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pi-purge-webui-'));
}

test('webui MCP server: initialize, resources/list and resources/read return valid MCP App HTML', () => {
  const init = handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.ok(init.result.capabilities.tools);
  assert.ok(init.result.capabilities.resources);

  const listed = handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
  assert.equal(listed.result.resources.length, 1);
  assert.equal(listed.result.resources[0].uri, 'ui://gemini-purge/panel');

  const read = handleRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: 'ui://gemini-purge/panel' },
  });
  const html = read.result.contents[0].text;
  assert.equal(html, readPanelHtml());
  assert.ok(html.includes('Gemini Purge 控制台'));
  assert.ok(html.includes('ui/initialize'));
});

test('webui MCP server: state update, prompt save/reset, backups and report work on isolated home', async () => {
  const home = tempHome();
  try {
    const status0 = await handleToolCall('purge_status', {}, { home });
    assert.equal(status0.isError, false);
    assert.equal(status0.structuredContent.ok, true);
    assert.equal(status0.structuredContent.state.overlayProfile, 'full');

    const updated = await handleToolCall(
      'purge_update_state',
      { patch: { overlayProfile: 'lite', retryMax: 2, refusalFailover: true, autoUpdateCheck: false } },
      { home },
    );
    assert.equal(updated.isError, false);
    assert.equal(updated.structuredContent.state.overlayProfile, 'lite');
    assert.equal(updated.structuredContent.state.retryMax, 2);
    assert.equal(updated.structuredContent.state.refusalFailover, true);
    assert.equal(updated.structuredContent.state.autoUpdateCheck, false);

    const saved = await handleToolCall('purge_prompt_save', { text: '<custom_prompt>hello</custom_prompt>' }, { home });
    assert.equal(saved.isError, false);
    assert.equal(saved.structuredContent.isDefault, false);

    const got = await handleToolCall('purge_prompt_get', {}, { home });
    assert.equal(got.structuredContent.text, '<custom_prompt>hello</custom_prompt>');

    const reset = await handleToolCall('purge_prompt_save', { reset: true }, { home });
    assert.equal(reset.isError, false);
    assert.equal(reset.structuredContent.isDefault, true);

    const backups = await handleToolCall('purge_backups', {}, { home });
    assert.equal(backups.isError, false);
    assert.ok(backups.structuredContent.count >= 2);

    const report = await handleToolCall('purge_report', { days: 7 }, { home });
    assert.equal(report.isError, false);
    assert.equal(report.structuredContent.totalRuns, 0);

    const audit = await handleToolCall('purge_audit', { limit: 10 }, { home });
    assert.equal(audit.isError, false);
    assert.ok(audit.structuredContent.entries.length >= 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('setup-webui: installs, preserves other servers, supports dry-run, project scope and remove', () => {
  const root = tempHome();
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const agentDir = path.join(root, 'agent');
    const home = path.join(agentDir, 'gemini-purge');
    process.env.PI_CODING_AGENT_DIR = agentDir;

    // Seed an existing MCP server to ensure it is preserved
    fs.mkdirSync(agentDir, { recursive: true });
    const globalMcp = path.join(agentDir, 'mcp.json');
    fs.writeFileSync(
      globalMcp,
      JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'], enabled: true } } }, null, 2) + '\n',
      'utf8',
    );

    // Dry run must not mutate mcp.json
    const dry = executeManagement(['setup-webui', '--dry-run'], { home });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.changed, true);
    assert.equal(JSON.parse(fs.readFileSync(globalMcp, 'utf8')).mcpServers['gemini-purge-panel'], undefined);

    // Global install
    const installed = executeManagement(['setup-webui'], { home });
    assert.equal(installed.ok, true);
    assert.equal(installed.scope, 'global');
    assert.equal(installed.changed, true);
    const saved = JSON.parse(fs.readFileSync(globalMcp, 'utf8'));
    assert.ok(saved.mcpServers.existing, 'existing MCP server preserved');
    assert.equal(saved.mcpServers['gemini-purge-panel'].command, process.execPath);
    assert.ok(saved.mcpServers['gemini-purge-panel'].args[0].endsWith(path.join('lib', 'webui-mcp-server.js')));
    assert.equal(saved.mcpServers['gemini-purge-panel'].enabled, true);

    // Idempotent second run
    const again = executeManagement(['setup-webui'], { home });
    assert.equal(again.changed, false);

    // Project scope install
    const projectDir = path.join(root, 'workspace');
    const projectRes = executeManagement(['setup-webui', '--scope', 'project', '--cwd', projectDir], { home });
    assert.equal(projectRes.ok, true);
    assert.equal(projectRes.scope, 'project');
    const projectMcp = path.join(projectDir, '.pi', 'mcp.json');
    assert.ok(fs.existsSync(projectMcp));
    assert.ok(JSON.parse(fs.readFileSync(projectMcp, 'utf8')).mcpServers['gemini-purge-panel']);

    // Global remove preserves existing server
    const removed = executeManagement(['setup-webui', '--remove'], { home });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    const afterRemove = JSON.parse(fs.readFileSync(globalMcp, 'utf8'));
    assert.ok(afterRemove.mcpServers.existing);
    assert.equal(afterRemove.mcpServers['gemini-purge-panel'], undefined);

    // Invalid scope throws 400
    assert.throws(() => executeManagement(['setup-webui', '--scope', 'invalid'], { home }), /global or project/);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
