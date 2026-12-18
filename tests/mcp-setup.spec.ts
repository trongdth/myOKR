import { test, expect, type Page } from '@playwright/test';

async function bootApp(
  page: Page,
  opts: {
    bridgeEnabled?: boolean;
    legacyDelete?: boolean;
    statusFailures?: number;
    runtimeFailures?: number;
  } = {},
) {
  await page.addInitScript(({ bridgeEnabled, legacyDelete, statusFailures, runtimeFailures }) => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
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

test.describe('AI & MCP settings', () => {
  test('shows factual server and bridge status with a merge-ready config and no secrets', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);

    const tabs = page.locator('.settings-tabs .plan-tab');
    await expect(tabs).toHaveCount(3);
    await expect(tabs.nth(2)).toHaveText('AI & MCP');

    const mcp = page.locator('.mcp-settings');
    await expect(mcp.getByText('Server available', { exact: true })).toBeVisible();
    await expect(mcp).toContainText('Write bridge off');
    await expect(mcp).not.toContainText('Connected');
    await expect(mcp.getByRole('button', { name: 'Rotate token' })).toBeDisabled();

    const writeSwitch = mcp.getByRole('switch', { name: 'Allow AI edits (local write bridge)' });
    const deleteSwitch = mcp.getByRole('switch', { name: 'Allow AI to delete items' });
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(deleteSwitch).toBeDisabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');

    const preview = mcp.locator('.mcp-config-preview');
    const entryText = await preview.textContent();
    expect(entryText).toContain('"myokr"');
    expect(entryText).toContain('"MYOKR_DATA_PATH"');
    expect(entryText).not.toMatch(/[0-9a-f]{64}/i);
    expect(entryText).not.toContain('/mock/com.trongdth.myokr.bridge');
    const parsed = JSON.parse(`{${entryText}}`) as {
      myokr: { command: string; args: string[]; env: Record<string, string> };
    };
    expect(parsed.myokr.command).toBe('/Applications/myOKR.app/Contents/MacOS/myokr-mcp');
    expect(parsed.myokr.args).toEqual([]);
    expect(parsed.myokr.env.MYOKR_DATA_PATH).toBe(
      '/Users/test/Library/Application Support/com.trongdth.myokr/myokr-data.automerge',
    );

    const before = await preview.textContent();
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(mcp).toContainText('Write bridge listening');
    await expect(mcp).toContainText('Waiting for a request');
    await expect(deleteSwitch).toBeEnabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(preview).toHaveText(before ?? '');

    const calls = await page.evaluate(() => window.__tauriInvokeCalls ?? []);
    const startCalls = calls.filter((call) => call.cmd === 'mcp_bridge_start');
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].args?.deleteEnabled).toBeUndefined();
    expect(await page.evaluate(() => localStorage.getItem('myokr_mcp_bridge_enabled'))).toBe('true');
  });

  test('opens the AI & MCP tab from the canonical settings deep link', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('myokr-navigate-to-section', { detail: 'mcp' }));
    });
    await expect(page.locator('.settings-shell')).toBeVisible();
    await expect(page.locator('.settings-header-title')).toHaveText('AI & MCP');
    expect(await page.evaluate(() => localStorage.getItem('myokr_active_section'))).toBe('settings');
  });

  test('copies the exact merge entry and reports clipboard failure instead of claiming success', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);

    const preview = page.locator('.mcp-config-preview');
    const entryText = await preview.textContent();
    const copyButton = page.getByRole('button', { name: 'Copy config' });
    await copyButton.click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await page.evaluate(() => window.__mockClipboardText)).toBe(entryText);
    await expect(page.locator('.mcp-copy-help')).toContainText('Paste it into your client config');

    await expect(page.getByRole('button', { name: 'Copy config' })).toBeVisible({ timeout: 4_000 });
    await page.evaluate(() => { window.__mockClipboardShouldFail = true; });
    await page.getByRole('button', { name: 'Copy config' }).click();
    await expect(page.locator('.mcp-copy-help')).toContainText('Clipboard is unavailable in this test.');
    await expect(page.getByRole('button', { name: 'Copied' })).toHaveCount(0);
  });

  test('auto-starts once from preference, clears the legacy delete key, and resets delete access on reload', async ({ page }) => {
    await bootApp(page, { bridgeEnabled: true, legacyDelete: true });

    const callsBefore = await page.evaluate(() => window.__tauriInvokeCalls ?? []);
    expect(callsBefore.filter((call) => call.cmd === 'mcp_bridge_start')).toHaveLength(1);
    expect(await page.evaluate(() => localStorage.getItem('myokr_mcp_allow_delete'))).toBeNull();

    const writeSwitch = page.locator('.mcp-settings').getByRole('switch', { name: 'Allow AI edits (local write bridge)' });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    const deleteSwitch = mcp.getByRole('switch', { name: 'Allow AI to delete items' });
    await expect(mcp).toContainText('Write bridge listening');
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(deleteSwitch).toBeEnabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');

    await deleteSwitch.click();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'true');

    // A new bridge session always starts with delete OFF, including when the
    // bridge was stopped and enabled again in the same app session.
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(deleteSwitch).toBeDisabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(deleteSwitch).toBeEnabled();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');
    await deleteSwitch.click();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'true');

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });
    await openMcpTab(page);
    await expect(mcp).toContainText('Write bridge listening');
    await expect(mcp.getByRole('switch', { name: 'Allow AI to delete items' })).toHaveAttribute('aria-checked', 'false');
    const callsAfter = await page.evaluate(() => window.__tauriInvokeCalls ?? []);
    expect(callsAfter.filter((call) => call.cmd === 'mcp_bridge_start')).toHaveLength(1);
  });

  test('reports start and stop failures without lying about runtime or saved preference', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);

    const mcp = page.locator('.mcp-settings');
    const writeSwitch = mcp.getByRole('switch', { name: 'Allow AI edits (local write bridge)' });
    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_bridge_start', 'Port is busy.'));
    await writeSwitch.click();
    await expect(mcp.getByRole('alert')).toContainText('Port is busy.');
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'false');
    expect(await page.evaluate(() => localStorage.getItem('myokr_mcp_bridge_enabled'))).toBe('false');

    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_bridge_start', null));
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_bridge_stop', 'Bridge did not stop.'));
    await writeSwitch.click();
    await expect(mcp.getByRole('alert')).toContainText('Bridge did not stop.');
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    expect(await page.evaluate(() => localStorage.getItem('myokr_mcp_bridge_enabled'))).toBe('true');

    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_bridge_stop', null));
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'false');
    expect(await page.evaluate(() => localStorage.getItem('myokr_mcp_bridge_enabled'))).toBe('false');
  });

  test('recovers when the initial bridge-status read fails', async ({ page }) => {
    await bootApp(page, { statusFailures: 1 });
    await openMcpTab(page);

    const mcp = page.locator('.mcp-settings');
    await expect(mcp.getByRole('alert')).toContainText('Could not read local MCP status:');
    const retry = mcp.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeVisible();

    const writeSwitch = mcp.getByRole('switch', { name: 'Allow AI edits (local write bridge)' });
    await expect(writeSwitch).toBeDisabled();

    await retry.click();
    await expect(mcp.getByRole('alert')).toHaveCount(0);
    await expect(mcp).toContainText('Write bridge off');
    await expect(writeSwitch).toBeEnabled();
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
  });

  test('gates delete and token rotation on a running bridge, with confirm, success and failure states', async ({ page }) => {
    await bootApp(page, { bridgeEnabled: true });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    const deleteSwitch = mcp.getByRole('switch', { name: 'Allow AI to delete items' });
    const rotateButton = mcp.getByRole('button', { name: 'Rotate token' });

    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_set_delete_enabled', 'Delete gate failed.'));
    await deleteSwitch.click();
    await expect(mcp.getByRole('alert')).toContainText('Delete gate failed.');
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'false');
    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_set_delete_enabled', null));
    await deleteSwitch.click();
    await expect(deleteSwitch).toHaveAttribute('aria-checked', 'true');

    await expect(rotateButton).toBeEnabled();
    await rotateButton.click();
    const modal = page.locator('.confirm-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('Rotate access token?');
    await modal.getByRole('button', { name: 'Cancel' }).click();
    await expect(modal).toHaveCount(0);
    expect(await page.evaluate(() => (window.__tauriInvokeCalls ?? []).filter((call) => call.cmd === 'mcp_rotate_token').length)).toBe(0);

    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_rotate_token', 'Token write failed.'));
    await rotateButton.click();
    await page.locator('.confirm-modal').getByRole('button', { name: 'Rotate token' }).click();
    await expect(page.locator('.confirm-modal')).toHaveCount(0);
    await expect(mcp.getByRole('alert')).toContainText('Token write failed.');
    await expect(mcp.getByText('Token rotated. New requests will use the new token.')).toHaveCount(0);

    await page.evaluate(() => window.__setMockMcpCommandFailure!('mcp_rotate_token', null));
    await rotateButton.click();
    await page.locator('.confirm-modal').getByRole('button', { name: 'Rotate token' }).click();
    await expect(mcp.getByText('Token rotated. New requests will use the new token.')).toBeVisible();
    expect(await page.evaluate(() => (window.__tauriInvokeCalls ?? []).filter((call) => call.cmd === 'mcp_rotate_token').length)).toBe(2);
  });

  test('surfaces a missing runtime, recovers after a recheck, and changes client-specific guidance', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({ available: false, platform: 'windows' }));
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    await expect(mcp.getByText('Server not found', { exact: true })).toBeVisible();
    await expect(mcp).toContainText('The bundled MCP server is missing from this installation.');
    await expect(mcp.locator('.mcp-config-preview')).toHaveCount(0);
    await expect(mcp.getByRole('button', { name: 'Copy config' })).toHaveCount(0);

    const preset = mcp.getByRole('combobox', { name: 'AI client preset' });
    await expect(preset).toContainText('Claude Desktop');
    await expect(mcp.locator('.mcp-preset-copy')).toContainText('%APPDATA%\\Claude\\claude_desktop_config.json');
    await preset.click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Google Antigravity' }).click();
    await expect(mcp.locator('.mcp-preset-copy')).toContainText('~/.gemini/config/mcp_config.json');
    await expect(mcp.locator('.mcp-preset-copy')).toContainText('Copy Config File Path');

    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({ available: true }));
    await mcp.getByRole('button', { name: 'Check again' }).click();
    await expect(mcp.getByText('Server available', { exact: true })).toBeVisible();
    await expect(mcp.locator('.mcp-config-preview')).toBeVisible();
  });

  test('does not show macOS config guidance while the runtime platform is unknown', async ({ page }) => {
    await bootApp(page, { runtimeFailures: 99 });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');

    await expect(mcp).toContainText('myOKR could not inspect its local MCP runtime.');
    await expect(mcp.locator('.mcp-preset-copy')).not.toContainText('~/Library/Application Support/Claude');

    await page.evaluate(() => {
      window.__setMockMcpRuntimeInfo!({ platform: 'windows', available: true });
      window.__mockMcpPrebootFailures = {};
    });
    await mcp.getByRole('button', { name: 'Check again' }).click();
    await expect(mcp.locator('.mcp-preset-copy')).toContainText('%APPDATA%\\Claude\\claude_desktop_config.json');
  });

  test('refreshes last-request activity on the polling loop while the tab is open', async ({ page }) => {
    await bootApp(page, { bridgeEnabled: true });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    await page.evaluate(async () => {
      await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'mcp-status-poll',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'read',
        op: 'focus_get_day_plan',
        params: {},
      });
    });
    await expect(mcp).toContainText('Last request', { timeout: 5_000 });
  });

  test('coalesces overlapping bridge-status polls instead of stacking requests', async ({ page }) => {
    await bootApp(page);
    const statusCalls = await page.evaluate(async () => {
      window.__delayNextMcpStatusResponse!(300);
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
});
