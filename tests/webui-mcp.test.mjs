import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleRpcMessage, handleToolCall, readPanelHtml } from '../lib/webui-mcp-server.js';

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

test('webui MCP server: state update, prompt save/reset, backups and report work on isolated home', () => {
  const home = tempHome();
  try {
    const status0 = handleToolCall('purge_status', {}, { home });
    assert.equal(status0.isError, false);
    assert.equal(status0.structuredContent.ok, true);
    assert.equal(status0.structuredContent.state.overlayProfile, 'full');

    const updated = handleToolCall(
      'purge_update_state',
      { patch: { overlayProfile: 'lite', retryMax: 2, refusalFailover: true } },
      { home },
    );
    assert.equal(updated.isError, false);
    assert.equal(updated.structuredContent.state.overlayProfile, 'lite');
    assert.equal(updated.structuredContent.state.retryMax, 2);
    assert.equal(updated.structuredContent.state.refusalFailover, true);

    const saved = handleToolCall('purge_prompt_save', { text: '<custom_prompt>hello</custom_prompt>' }, { home });
    assert.equal(saved.isError, false);
    assert.equal(saved.structuredContent.isDefault, false);

    const got = handleToolCall('purge_prompt_get', {}, { home });
    assert.equal(got.structuredContent.text, '<custom_prompt>hello</custom_prompt>');

    const reset = handleToolCall('purge_prompt_save', { reset: true }, { home });
    assert.equal(reset.isError, false);
    assert.equal(reset.structuredContent.isDefault, true);

    const backups = handleToolCall('purge_backups', {}, { home });
    assert.equal(backups.isError, false);
    assert.ok(backups.structuredContent.count >= 2);

    const report = handleToolCall('purge_report', { days: 7 }, { home });
    assert.equal(report.isError, false);
    assert.equal(report.structuredContent.totalRuns, 0);

    const audit = handleToolCall('purge_audit', { limit: 10 }, { home });
    assert.equal(audit.isError, false);
    assert.ok(audit.structuredContent.entries.length >= 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
