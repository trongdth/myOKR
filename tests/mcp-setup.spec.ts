import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

const SHOT_DIR = process.env.MCP_HTTP_SHOT_DIR;

async function maybeCapture(page: Page, filename: string) {
  if (!SHOT_DIR) return;
  await fs.mkdir(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
}

async function bootApp(
  page: Page,
  opts: {
    httpEnabled?: boolean;
    bridgeEnabled?: boolean;
    legacyDelete?: boolean;
    statusFailures?: number;
    runtimeFailures?: number;
  } = {},
) {
  await page.addInitScript(({ httpEnabled, bridgeEnabled, legacyDelete, statusFailures, runtimeFailures }) => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    if (httpEnabled) window.localStorage.setItem('myokr_mcp_http_enabled', 'true');
    if (bridgeEnabled) window.localStorage.setItem('myokr_mcp_bridge_enabled', 'true');
    if (legacyDelete) window.localStorage.setItem('myokr_mcp_allow_delete', 'true');
    const failures: Record<string, number> = {};
    if (statusFailures) failures.mcp_bridge_status = statusFailures;
    if (runtimeFailures) failures.mcp_get_runtime_info = runtimeFailures;
    if (statusFailures || runtimeFailures) {
      (window as unknown as { __mockMcpPrebootFailures?: Record<string, number> })
        .__mockMcpPrebootFailures = failures;
    }
  }, opts);
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });
  await page.waitForFunction(() => Boolean(window.__setMockMcpRuntimeInfo));
}

async function openMcpTab(page: Page) {
  await page.locator('.app-sidebar button[title="Settings"]').click();
  await expect(page.locator('.settings-shell')).toBeVisible();
  await page.locator('.settings-tabs .plan-tab', { hasText: 'AI & MCP' }).click();
  await expect(page.locator('.settings-header-title')).toHaveText('AI & MCP');
  await expect(page.locator('.mcp-settings')).toBeVisible();
}

test.describe('AI & MCP settings (HTTP URL + stdio fallback)', () => {
  test('defaults to HTTP URL mode, full valid JSON, masked token, and independent Read/Write/Delete switches', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);

    const mcp = page.locator('.mcp-settings');
    await expect(mcp.getByText('Server available', { exact: true })).toBeVisible();
    await expect(mcp).toContainText('Local MCP server stopped');

    const runSwitch = mcp.getByRole('switch', { name: 'Run local MCP server' });
    const readSwitch = mcp.getByRole('switch', { name: 'Allow AI reads' });
    const writeSwitch = mcp.getByRole('switch', { name: 'Allow AI edits (write bridge)' });
    const deleteSwitch = mcp.getByRole('switch', { name: 'Allow AI to delete items' });
    const urlTokenSwitch = mcp.getByRole('switch', { name: 'Allow token in URL query' });

    await expect(runSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(readSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(deleteSwitch).toBeDisabled();
    await expect(urlTokenSwitch).toHaveAttribute('aria-checked', 'false');

    // Preview must mask the real token while showing valid standalone JSON.
    const preview = mcp.locator('.mcp-config-preview').first();
    const previewText = await preview.textContent();
    expect(previewText).toContain('<YOUR_TOKEN>');
    expect(previewText).not.toMatch(/[0-9a-f]{64}/i);
    const parsed = JSON.parse(previewText ?? '') as {
      mcpServers: { myokr: { url: string; headers: { Authorization: string } } };
    };
    expect(parsed.mcpServers.myokr.url).toBe('http://127.0.0.1:47821/mcp');
    expect(parsed.mcpServers.myokr.headers.Authorization).toBe('Bearer <YOUR_TOKEN>');

    // Copy config injects the real token straight into clipboard.
    await mcp.getByRole('button', { name: 'Copy config' }).click();
    await expect(mcp.getByRole('button', { name: 'Copied' })).toBeVisible();
    const copiedText = await page.evaluate(() => window.__mockClipboardText ?? '');
    const copiedParsed = JSON.parse(copiedText) as {
      mcpServers: { myokr: { headers: { Authorization: string } } };
    };
    expect(copiedParsed.mcpServers.myokr.headers.Authorization).toMatch(/^Bearer [0-9a-f]{64}$/);

    // Start HTTP server & test connection probe.
    await runSwitch.click();
    await expect(runSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(mcp).toContainText('Listening on http://127.0.0.1:47821/mcp');
    await mcp.getByRole('button', { name: 'Test connection' }).click();
    await expect(mcp).toContainText('Connection OK. 30 tools ready (12 ms).');

    // Enabling Write starts internal bridge & enables session-only Delete switch.
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(deleteSwitch).toBeEnabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');

    if (SHOT_DIR) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      await maybeCapture(page, 'mcp-http-settings-1280.png');
      await mcp.getByRole('button', { name: 'Copy config' }).scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await maybeCapture(page, 'mcp-http-client-setup-1280.png');
      await page.setViewportSize({ width: 860, height: 800 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(450);
      await maybeCapture(page, 'mcp-http-settings-860.png');
    }

    // Opt-in URL query token swaps config to ?token= and removes headers.
    await urlTokenSwitch.click();
    await expect(urlTokenSwitch).toHaveAttribute('aria-checked', 'true');
    const urlPreview = JSON.parse((await preview.textContent()) ?? '') as {
      mcpServers: { myokr: { url: string; headers?: Record<string, string> } };
    };
    expect(urlPreview.mcpServers.myokr.url).toBe('http://127.0.0.1:47821/mcp?token=<YOUR_TOKEN>');
    expect(urlPreview.mcpServers.myokr.headers).toBeUndefined();
  });

  test('switches between HTTP presets and Stdio sidecar fallback (including Claude Desktop auto-switch)', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);

    const mcp = page.locator('.mcp-settings');
    const preset = mcp.getByRole('combobox', { name: 'AI client preset' });

    await preset.click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Claude Code' }).click();
    await expect(mcp.locator('.mcp-config-preview').first()).toContainText('claude mcp add --transport http myokr');
    await expect(mcp.locator('.mcp-config-preview').nth(1)).toContainText('"type": "http"');

    await preset.click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Codex CLI' }).click();
    await expect(mcp.locator('.mcp-config-preview').first()).toContainText('[mcp_servers.myokr]');
    await expect(mcp.locator('.mcp-config-preview').first()).toContainText('bearer_token_env_var = "MYOKR_MCP_TOKEN"');

    await preset.click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Claude Desktop' }).click();
    await expect(mcp.getByRole('tab', { name: 'Stdio proxy (Claude Desktop)' })).toHaveAttribute('aria-selected', 'true');
    const stdioJson = JSON.parse((await mcp.locator('.mcp-config-preview').first().textContent()) ?? '') as {
      mcpServers: { myokr: { command: string; args: string[]; env?: Record<string, string> } };
    };
    expect(stdioJson.mcpServers.myokr.command).toBe('/Applications/myOKR.app/Contents/MacOS/myokr-mcp-stdio');
    expect(stdioJson.mcpServers.myokr.args).toEqual([]);
    expect(stdioJson.mcpServers.myokr.env).toBeUndefined();

    // Entry only toggle omits outer mcpServers wrapper.
    await mcp.getByRole('button', { name: 'Entry only' }).click();
    const entryText = await mcp.locator('.mcp-config-preview').first().textContent();
    expect(entryText).toContain('"myokr": {');
    expect(entryText).not.toContain('"mcpServers"');
  });

  test('auto-starts HTTP server, clears legacy delete key, resets delete on write restart, and rotates token live', async ({ page }) => {
    await bootApp(page, { httpEnabled: true, bridgeEnabled: true, legacyDelete: true });
    expect(await page.evaluate(() => localStorage.getItem('myokr_mcp_allow_delete'))).toBeNull();

    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    const writeSwitch = mcp.getByRole('switch', { name: 'Allow AI edits (write bridge)' });
    const deleteSwitch = mcp.getByRole('switch', { name: 'Allow AI to delete items' });

    await expect(mcp).toContainText('Listening on http://127.0.0.1:47821/mcp');
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(deleteSwitch).toBeEnabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');

    await deleteSwitch.click();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'true');

    // Stopping and restarting writes resets delete access back to OFF.
    await writeSwitch.click();
    await expect(deleteSwitch).toBeDisabled();
    await writeSwitch.click();
    await expect(deleteSwitch).toBeEnabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');

    // Reveal, rotate, and confirm new token differs.
    await mcp.getByRole('button', { name: 'Reveal' }).click();
    const beforeToken = await mcp.locator('.mcp-token-value').textContent();
    expect(beforeToken).toMatch(/^[0-9a-f]{64}$/);

    await mcp.getByRole('button', { name: 'Rotate token' }).click();
    await expect(page.locator('.confirm-modal')).toBeVisible();
    await page.locator('.confirm-modal').getByRole('button', { name: 'Rotate token' }).click();
    await expect(mcp.getByText('Token rotated. Update any AI client using the previous token.')).toBeVisible();

    await mcp.getByRole('button', { name: 'Reveal' }).click();
    const afterToken = await mcp.locator('.mcp-token-value').textContent();
    expect(afterToken).toMatch(/^[0-9a-f]{64}$/);
    expect(afterToken).not.toBe(beforeToken);
  });

  test('reports clipboard failure and missing runtime cleanly', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => { window.__mockClipboardShouldFail = true; });
    await openMcpTab(page);

    const mcp = page.locator('.mcp-settings');
    await mcp.getByRole('button', { name: 'Copy config' }).click();
    await expect(mcp.locator('.mcp-copy-help')).toContainText('Clipboard is unavailable in this test.');
    await expect(mcp.getByRole('button', { name: 'Copied' })).toHaveCount(0);

    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({ available: false, platform: 'windows' }));
    await page.locator('.settings-tabs .plan-tab', { hasText: 'Session defaults' }).click();
    await page.locator('.settings-tabs .plan-tab', { hasText: 'AI & MCP' }).click();
    await expect(mcp.getByText('Stdio proxy missing', { exact: true })).toBeVisible();
    await expect(mcp.getByRole('switch', { name: 'Run local MCP server' })).toBeEnabled();
    await mcp.getByRole('tab', { name: 'Stdio proxy (Claude Desktop)' }).click();
    await page.getByRole('combobox', { name: 'AI client preset' }).click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Claude Desktop' }).click();
    await expect(mcp.locator('.mcp-preset-copy')).toContainText('%APPDATA%\\Claude\\claude_desktop_config.json');
    await expect(mcp.locator('.mcp-config-unavailable')).toBeVisible();
  });

  test('opens AI & MCP tab from deep link and coalesces overlapping status polls', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('myokr-navigate-to-section', { detail: 'mcp' }));
    });
    await expect(page.locator('.settings-header-title')).toHaveText('AI & MCP');
    expect(await page.evaluate(() => localStorage.getItem('myokr_active_section'))).toBe('settings');

    const statusCalls = await page.evaluate(async () => {
      window.__delayNextMcpStatusResponse!(250);
      const countCalls = () =>
        (window.__tauriInvokeCalls ?? []).filter((call) => call.cmd === 'mcp_bridge_status').length;
      const before = countCalls();
      const controller = await import('/src/lib/mcp-bridge-controller.ts');
      await Promise.all([
        controller.refreshMcpBridgeStatus(),
        controller.refreshMcpBridgeStatus(),
        controller.refreshMcpBridgeStatus(),
      ]);
      return countCalls() - before;
    });
    expect(statusCalls).toBe(1);
  });

  test('runs lazy in-app MCP engine end-to-end (30 tools, live read, write, and delete gate)', async ({ page }) => {
    await bootApp(page);

    const res = await page.evaluate(async () => {
      const mod = await import('/src/lib/mcp-inapp-server.ts');
      const call = async (body: unknown, deleteEnabled = false) => {
        const out = await mod.handleInAppMcpRequest({
          requestId: `test-${Math.random()}`,
          deadlineEpochMs: Date.now() + 10_000,
          body: JSON.stringify(body),
          accept: 'application/json, text/event-stream',
          deleteEnabled,
        });
        return { status: out.status, json: out.body ? JSON.parse(out.body) : null };
      };

      const init = await call({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'pw-test', version: '1.0.0' },
        },
      });
      const list = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const cycles = await call({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'plan_list_cycles', arguments: {} },
      });
      const created = await call({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'plan_create_task', arguments: { title: 'In-app MCP task' } },
      });
      const createdPayload = JSON.parse(created.json.result.content[0].text);
      const taskId = createdPayload.task.id;
      const deleteBlocked = await call({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'plan_delete_task', arguments: { taskId, confirm: true } },
      }, false);
      const deleteAllowed = await call({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'plan_delete_task', arguments: { taskId, confirm: true } },
      }, true);

      return {
        initStatus: init.status,
        toolCount: list.json.result.tools.length,
        cyclesOk: !cycles.json.result.isError,
        createdTitle: createdPayload.task.title,
        deleteBlockedIsError: Boolean(deleteBlocked.json.result.isError),
        deleteAllowedIsError: Boolean(deleteAllowed.json.result.isError),
      };
    });

    expect(res).toEqual({
      initStatus: 200,
      toolCount: 30,
      cyclesOk: true,
      createdTitle: 'In-app MCP task',
      deleteBlockedIsError: true,
      deleteAllowedIsError: false,
    });
  });
});
