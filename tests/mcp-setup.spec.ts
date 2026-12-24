import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

const SHOT_DIR = process.env.MCP_HTTP_SHOT_DIR;

async function maybeCapture(page: Page, filename: string) {
  if (!SHOT_DIR) return;
  await fs.mkdir(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
}

interface BootOptions {
  /** localStorage as the last session left it. Written once, so a reload sees what the app saved. */
  saved?: Record<string, string>;
  /** How many times each Tauri command fails before it works, from the first call of the launch. */
  failures?: Record<string, number>;
}

async function bootApp(page: Page, opts: BootOptions = {}) {
  await page.addInitScript(({ saved, failures }: BootOptions) => {
    if (window.sessionStorage.getItem('booted')) return;
    window.sessionStorage.setItem('booted', 'true');
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    for (const [key, value] of Object.entries(saved ?? {})) window.localStorage.setItem(key, value);
    window.__mockMcpPrebootFailures = failures;
  }, opts);
  await page.goto('/');
  await waitForApp(page);
}

async function waitForApp(page: Page) {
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

function controls(page: Page) {
  const mcp = page.locator('.mcp-settings');
  return {
    mcp,
    run: mcp.getByRole('switch', { name: 'Run local MCP server' }),
    reads: mcp.getByRole('switch', { name: 'Allow AI reads' }),
    edits: mcp.getByRole('switch', { name: 'Allow AI edits (write bridge)' }),
    deletes: mcp.getByRole('switch', { name: 'Allow AI to delete items' }),
    port: mcp.getByLabel('Local port'),
  };
}

const isOn = (on: boolean) => ['aria-checked', String(on)] as const;

function savedPrefs(page: Page) {
  return page.evaluate(() => ({
    server: localStorage.getItem('myokr_mcp_http_enabled'),
    reads: localStorage.getItem('myokr_mcp_allow_read'),
    edits: localStorage.getItem('myokr_mcp_bridge_enabled'),
  }));
}

/** What the app asked Rust to start the server with, most recent last. */
function serverStarts(page: Page) {
  return page.evaluate(() =>
    (window.__tauriInvokeCalls ?? []).filter((c) => c.cmd === 'mcp_http_start').map((c) => c.args));
}

test.describe('AI & MCP settings (HTTP URL + stdio fallback)', () => {
  test('a failed auto-start keeps the saved permissions and port for the next try', async ({ page }) => {
    await bootApp(page, {
      saved: {
        myokr_mcp_http_enabled: 'true',
        myokr_mcp_http_port: '50123',
        myokr_mcp_allow_read: 'false',
        myokr_mcp_bridge_enabled: 'true',
      },
      failures: { mcp_http_start: 1 },
    });
    await openMcpTab(page);
    const { mcp, run, reads, edits, port } = controls(page);

    await expect(mcp.getByRole('alert')).toContainText('Could not start the local MCP HTTP server');
    await expect(port).toHaveValue('50123');
    await expect(reads).toHaveAttribute(...isOn(false));
    await expect(edits).toHaveAttribute(...isOn(true));

    await run.click();
    await expect(mcp).toContainText('Listening on http://127.0.0.1:50123/mcp');
    expect((await serverStarts(page)).at(-1)).toEqual({
      port: 50123,
      allowRead: false,
      allowWrite: true,
      allowUrlToken: false,
    });
    expect(await savedPrefs(page)).toEqual({ server: 'true', reads: 'false', edits: 'true' });
  });

  test('choices saved for the write bridge carry over when the server starts', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_bridge_enabled: 'true', myokr_mcp_allow_read: 'false' } });
    await openMcpTab(page);
    const { mcp, run, reads, edits } = controls(page);

    // The tab polls Rust while the bridge runs. Rust only knows its own defaults here.
    await page.evaluate(() => { window.__tauriInvokeCalls = []; });
    await page.waitForFunction(() =>
      (window.__tauriInvokeCalls ?? []).filter((c) => c.cmd === 'mcp_http_status').length >= 1);
    await expect(reads).toHaveAttribute(...isOn(false));
    await expect(edits).toHaveAttribute(...isOn(true));

    await run.click();
    await expect(mcp).toContainText('Listening on');
    expect((await serverStarts(page)).at(-1)).toMatchObject({ allowRead: false, allowWrite: true });
    await expect(reads).toHaveAttribute(...isOn(false));
    await expect(edits).toHaveAttribute(...isOn(true));
  });

  test('changing reads leaves the saved edits choice alone', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_bridge_enabled: 'true' } });
    await openMcpTab(page);
    const { reads, edits } = controls(page);

    await reads.click();

    await expect(reads).toHaveAttribute(...isOn(false));
    await expect(edits).toHaveAttribute(...isOn(true));
    expect(await savedPrefs(page)).toMatchObject({ reads: 'false', edits: 'true' });
  });

  test('edits turned off while the server is stopped stay off at the next start', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true', myokr_mcp_bridge_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp, run, edits } = controls(page);
    await run.click();
    await expect(mcp).toContainText('Local MCP server stopped');
    await expect(edits).toHaveAttribute(...isOn(true));

    await edits.click();

    await expect(edits).toHaveAttribute(...isOn(false));
    await run.click();
    await expect(mcp).toContainText('Listening on');
    await expect(edits).toHaveAttribute(...isOn(false));
    expect((await serverStarts(page)).at(-1)).toMatchObject({ allowWrite: false });

    await page.reload();
    await waitForApp(page);
    await openMcpTab(page);
    await expect(mcp).toContainText('Listening on');
    await expect(edits).toHaveAttribute(...isOn(false));
  });

  test('edits turned on while the server is stopped open the write bridge and carry over to the next start', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp, run, edits, deletes } = controls(page);

    await edits.click();
    await expect(edits).toHaveAttribute(...isOn(true));
    // Only a running write bridge unlocks deletes.
    await expect(deletes).toBeEnabled();
    expect(await serverStarts(page)).toHaveLength(0);

    await run.click();
    await expect(mcp).toContainText('Listening on');
    expect((await serverStarts(page)).at(-1)).toMatchObject({ allowWrite: true });
  });

  for (const command of ['mcp_http_status', 'mcp_bridge_status']) {
    test(`a failed first ${command} read can be retried`, async ({ page }) => {
      await bootApp(page, { failures: { [command]: 1 } });
      await openMcpTab(page);
      const { mcp, run } = controls(page);

      await expect(mcp.getByRole('alert')).toContainText('Could not read local MCP status');
      await mcp.getByRole('button', { name: 'Try again' }).click();

      await expect(mcp.getByRole('alert')).toHaveCount(0);
      await run.click();
      await expect(mcp).toContainText('Listening on');
    });
  }

  test('a write bridge that fails to auto-start keeps the saved edits choice', async ({ page }) => {
    await bootApp(page, {
      saved: { myokr_mcp_bridge_enabled: 'true' },
      failures: { mcp_bridge_start: 1 },
    });
    await openMcpTab(page);
    const { mcp, run, edits, deletes } = controls(page);

    await expect(mcp.getByRole('alert')).toContainText('Could not start the local write bridge');
    await expect(deletes).toBeDisabled();
    expect(await savedPrefs(page)).toMatchObject({ edits: 'true' });

    await run.click();
    await expect(mcp).toContainText('Listening on');
    await expect(edits).toHaveAttribute(...isOn(true));
    await expect(deletes).toBeEnabled();
  });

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
    await bootApp(page, {
      saved: {
        myokr_mcp_http_enabled: 'true',
        myokr_mcp_bridge_enabled: 'true',
        myokr_mcp_allow_delete: 'true',
      },
    });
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
          readEnabled: true,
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
