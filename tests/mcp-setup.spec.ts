import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import statusSample from './fixtures/mcp-http-status.json' with { type: 'json' };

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
  /** Tauri commands that do nothing until `window.__releaseMockMcpCommands` is called. */
  held?: string[];
}

async function bootApp(page: Page, opts: BootOptions = {}) {
  await page.addInitScript(({ saved, failures, held }: BootOptions) => {
    if (window.sessionStorage.getItem('booted')) return;
    window.sessionStorage.setItem('booted', 'true');
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    for (const [key, value] of Object.entries(saved ?? {})) window.localStorage.setItem(key, value);
    window.__mockMcpPrebootFailures = failures;
    window.__mockMcpHeldCommands = held;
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

/** Makes a Tauri command fail until it is called again with `null`. */
function failCommand(page: Page, command: string, message: string | null) {
  return page.evaluate(([cmd, msg]) => window.__setMockMcpCommandFailure!(cmd, msg), [command, message] as const);
}

async function chooseClient(page: Page, client: string) {
  await page.getByRole('combobox', { name: 'AI client preset' }).click();
  await page.locator('.sel-panel .sel-row', { hasText: client }).click();
}

const clipboard = (page: Page) => page.evaluate(() => window.__mockClipboardText ?? '');

/** As a page did that was reloaded since. */
function startServerElsewhere(page: Page) {
  return page.evaluate(async () => {
    const { invoke } = await import('/src/mocks/tauri-api.ts');
    await invoke('mcp_http_start', { port: 47821, allowRead: true, allowWrite: false, allowUrlToken: false });
  });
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
    expect(await savedPrefs(page)).toEqual({ server: 'false', reads: 'false', edits: 'true' });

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

  test('the server starts at launch with every saved choice', async ({ page }) => {
    await bootApp(page, {
      saved: {
        myokr_mcp_http_enabled: 'true',
        myokr_mcp_http_port: '50123',
        myokr_mcp_allow_read: 'false',
        myokr_mcp_bridge_enabled: 'true',
        myokr_mcp_allow_url_token: 'true',
      },
    });
    await openMcpTab(page);
    const { mcp, reads, edits } = controls(page);

    await expect(mcp).toContainText('Listening on http://127.0.0.1:50123/mcp');
    expect(await serverStarts(page)).toEqual([
      { port: 50123, allowRead: false, allowWrite: true, allowUrlToken: true },
    ]);
    await expect(reads).toHaveAttribute(...isOn(false));
    await expect(edits).toHaveAttribute(...isOn(true));
    await expect(mcp.getByRole('switch', { name: 'Allow token in URL query' })).toHaveAttribute(...isOn(true));
  });

  test('until the server has started at launch, the tab shows the saved choices and takes no new ones', async ({ page }) => {
    await bootApp(page, {
      saved: {
        myokr_mcp_http_enabled: 'true',
        myokr_mcp_http_port: '50123',
        myokr_mcp_allow_read: 'false',
        myokr_mcp_bridge_enabled: 'true',
      },
      // As while macOS asks to unlock the keychain.
      held: ['mcp_http_start'],
    });
    await openMcpTab(page);
    const { mcp, run, reads, edits, port } = controls(page);

    await expect(mcp).toContainText('Starting local MCP server');
    await expect(run).toHaveAttribute(...isOn(true));
    await expect(run).toBeDisabled();
    await expect(reads).toHaveAttribute(...isOn(false));
    await expect(edits).toHaveAttribute(...isOn(true));
    await expect(port).toHaveValue('50123');
    await expect(port).toBeDisabled();

    await page.evaluate(() => window.__releaseMockMcpCommands!());
    await expect(mcp).toContainText('Listening on http://127.0.0.1:50123/mcp');
  });

  test('a start that was still waiting when the page reloaded is picked up again', async ({ page }) => {
    await bootApp(page, { held: ['mcp_http_start'] });
    await openMcpTab(page);
    const { mcp, run } = controls(page);
    await run.click();
    await expect(mcp).toContainText('Starting local MCP server');

    await page.reload();
    await waitForApp(page);
    await openMcpTab(page);

    // Otherwise the tab offers its switches while the first start is about to use the old ones.
    await expect(mcp).toContainText('Listening on');
    await expect(run).toHaveAttribute(...isOn(true));
  });

  test('a stop that was still waiting when the page reloaded still counts', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' }, held: ['mcp_http_stop'] });
    await openMcpTab(page);
    const { mcp, run } = controls(page);
    await run.click();
    await expect(mcp).toContainText('Stopping local MCP server');

    await page.reload();
    await waitForApp(page);
    await openMcpTab(page);

    await expect(mcp).toContainText('Local MCP server stopped');
    expect(await serverStarts(page)).toEqual([]);
  });

  test('the tab notices a server that something else started', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp, run } = controls(page);
    await expect(run).toHaveAttribute(...isOn(false));

    await startServerElsewhere(page);

    await expect(mcp).toContainText('Listening on', { timeout: 5_000 });
    await expect(run).toHaveAttribute(...isOn(true));
  });

  test('a page that finds the server running with edits off leaves the write bridge closed', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_bridge_enabled: 'true' }, held: ['mcp_get_runtime_info'] });
    // The last page could not save that it started the server.
    await startServerElsewhere(page);
    await page.evaluate(() => window.__releaseMockMcpCommands!());
    await openMcpTab(page);
    const { mcp, edits } = controls(page);

    await expect(mcp).toContainText('Listening on');
    await expect(edits).toHaveAttribute(...isOn(false));
    const calls = await page.evaluate(() => window.__tauriInvokeCalls!.map((c) => c.cmd));
    expect(calls).not.toContain('mcp_bridge_start');
  });

  for (const failures of [1, 2]) {
    test(`a page that failed ${failures}x to read whether the server runs leaves the write bridge closed`, async ({ page }) => {
      await bootApp(page, {
        saved: { myokr_mcp_bridge_enabled: 'true' },
        failures: { mcp_http_status: failures },
        held: ['mcp_get_runtime_info'],
      });
      await startServerElsewhere(page);
      await page.evaluate(() => window.__releaseMockMcpCommands!());
      await openMcpTab(page);
      const { mcp, edits } = controls(page);

      await expect(mcp).toContainText('Listening on');
      await expect(edits).toHaveAttribute(...isOn(false));
      await expect(mcp.getByRole('alert')).toHaveCount(0);
      const bridge = await page.evaluate(async () => {
        const { invoke } = await import('/src/mocks/tauri-api.ts');
        return invoke<{ running: boolean }>('mcp_bridge_status');
      });
      expect(bridge.running).toBe(false);
    });
  }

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

  test('a changed permission shows before the tab asks Rust again', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp, reads, edits } = controls(page);
    await expect(mcp).toContainText('Listening on');
    await page.evaluate(() => { window.__mockMcpHeldCommands = ['mcp_http_status']; });

    await reads.click();
    await expect(reads).toHaveAttribute(...isOn(false));
    await edits.click();
    await expect(edits).toHaveAttribute(...isOn(true));
  });

  test('edits turned off while the server is stopped stay off at the next start', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true', myokr_mcp_bridge_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp, run, edits } = controls(page);
    await run.click();
    await expect(mcp).toContainText('Local MCP server stopped');
    await expect(edits).toHaveAttribute(...isOn(true));
    await expect(mcp.locator('.mcp-delete-row')).toContainText('Turn on the local MCP server to choose this.');

    await edits.click();

    await expect(edits).toHaveAttribute(...isOn(false));
    await expect(mcp.locator('.mcp-delete-row')).toContainText('Turn on AI edits to choose this.');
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
    test(`while ${command} cannot be read the tab says so, and it can be retried`, async ({ page }) => {
      await bootApp(page, { failures: { [command]: 99 } });
      await openMcpTab(page);
      const { mcp, run } = controls(page);
      await expect(mcp.getByRole('alert')).toContainText('Could not read local MCP status');

      // In one step, before the tab reads the status again by itself.
      const reads = await mcp.getByRole('button', { name: 'Try again' }).evaluate((button: HTMLElement, cmd) => {
        window.__mockMcpPrebootFailures = {};
        window.__tauriInvokes = [];
        button.click();
        return window.__tauriInvokes.filter((called) => called === cmd).length;
      }, command);

      expect(reads).toBe(1);
      await expect(mcp.getByRole('alert')).toHaveCount(0);
      await run.click();
      await expect(mcp).toContainText('Listening on');
    });
  }

  test('a write bridge that fails to auto-start keeps the saved edits choice', async ({ page }) => {
    await bootApp(page, {
      saved: { myokr_mcp_bridge_enabled: 'true' },
      failures: { mcp_bridge_start: 1, mcp_http_status: 1 },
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

  test('an alert about the write bridge goes away once edits are turned off', async ({ page }) => {
    await bootApp(page, {
      saved: { myokr_mcp_bridge_enabled: 'true' },
      failures: { mcp_bridge_start: 1 },
    });
    await openMcpTab(page);
    const { mcp, edits } = controls(page);
    await expect(mcp.getByRole('alert')).toContainText('Could not start the local write bridge');

    await edits.click();

    await expect(edits).toHaveAttribute(...isOn(false));
    await expect(mcp.getByRole('alert')).toHaveCount(0);
  });

  const switches = [
    { what: 'the server', control: 'run', key: 'server', on: 'mcp_http_start', off: 'mcp_http_stop', saved: {} },
    { what: 'edits with the server off', control: 'edits', key: 'edits', on: 'mcp_bridge_start', off: 'mcp_bridge_stop', saved: {} },
    {
      what: 'edits with the server on',
      control: 'edits',
      key: 'edits',
      on: 'mcp_http_set_permissions',
      off: 'mcp_http_set_permissions',
      saved: { myokr_mcp_http_enabled: 'true' },
    },
  ] as const;
  for (const { what, control, key, on, off, saved } of switches) {
    test(`switching ${what} shows a failure and saves only what took effect`, async ({ page }) => {
      await bootApp(page, { saved });
      await openMcpTab(page);
      const { mcp, [control]: toggle } = controls(page);

      await failCommand(page, on, 'It would not start.');
      await toggle.click();
      await expect(mcp.getByRole('alert')).toContainText('It would not start.');
      await expect(toggle).toHaveAttribute(...isOn(false));
      expect((await savedPrefs(page))[key]).not.toBe('true');

      await failCommand(page, on, null);
      await toggle.click();
      await expect(toggle).toHaveAttribute(...isOn(true));
      await expect(mcp.getByRole('alert')).toHaveCount(0);
      expect((await savedPrefs(page))[key]).toBe('true');

      await failCommand(page, off, 'It would not stop.');
      await toggle.click();
      await expect(mcp.getByRole('alert')).toContainText('It would not stop.');
      await expect(toggle).toHaveAttribute(...isOn(true));
      expect((await savedPrefs(page))[key]).toBe('true');

      await failCommand(page, off, null);
      await toggle.click();
      await expect(toggle).toHaveAttribute(...isOn(false));
      expect((await savedPrefs(page))[key]).toBe('false');
    });
  }

  test('edits that could not be turned on are still off at the next start', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp, run, edits } = controls(page);
    await failCommand(page, 'mcp_http_set_permissions', 'It would not start.');
    await edits.click();
    await expect(mcp.getByRole('alert')).toContainText('It would not start.');

    for (const on of [false, true]) {
      await run.click();
      await expect(run).toHaveAttribute(...isOn(on));
      await expect(edits).toHaveAttribute(...isOn(false));
    }

    expect((await serverStarts(page)).at(-1)).toMatchObject({ allowWrite: false });
  });

  // Rust's own test holds its status to the same sample.
  test('the stand-in for the server reports its status the way Rust does', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true', myokr_mcp_bridge_enabled: 'true' } });
    const { run } = controls(page);
    await openMcpTab(page);
    await expect(run).toHaveAttribute(...isOn(true));

    const status = await page.evaluate(async () => {
      const { invoke } = await import('/src/mocks/tauri-api.ts');
      return invoke('mcp_http_status');
    });

    expect(status).toEqual(statusSample);
  });

  test('a delete switch that fails stays off and says why', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true', myokr_mcp_bridge_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp, deletes } = controls(page);

    await failCommand(page, 'mcp_set_delete_enabled', 'Delete gate failed.');
    await deletes.click();
    await expect(mcp.getByRole('alert')).toContainText('Delete gate failed.');
    // Checked once: the next status poll would put a wrong switch right.
    expect(await deletes.getAttribute('aria-checked')).toBe('false');

    await failCommand(page, 'mcp_set_delete_enabled', null);
    await deletes.click();
    await expect(deletes).toHaveAttribute(...isOn(true));
    await expect(mcp.getByRole('alert')).toHaveCount(0);
  });

  test('rotating asks first, and a failure does not claim the token changed', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp } = controls(page);
    const modal = page.locator('.confirm-modal');
    const done = mcp.getByText('Token rotated.');
    const currentToken = async () => {
      await mcp.getByRole('button', { name: 'Reveal' }).click();
      const token = await mcp.locator('.mcp-token-value').textContent();
      await mcp.getByRole('button', { name: 'Hide' }).click();
      return token;
    };
    const rotate = async (answer: 'Cancel' | 'Rotate token') => {
      await mcp.getByRole('button', { name: 'Rotate token' }).click();
      await expect(modal).toContainText('Rotate access token?');
      await modal.getByRole('button', { name: answer }).click();
      await expect(modal).toHaveCount(0);
    };
    const original = await currentToken();
    expect(original).toMatch(/^[0-9a-f]{64}$/);

    await rotate('Cancel');
    expect(await currentToken()).toBe(original);

    await failCommand(page, 'mcp_http_rotate_token', 'The keychain is locked.');
    await rotate('Rotate token');
    await expect(mcp.getByRole('alert')).toContainText('The keychain is locked.');
    await expect(done).toHaveCount(0);
    expect(await currentToken()).toBe(original);

    await failCommand(page, 'mcp_http_rotate_token', null);
    await rotate('Rotate token');
    await expect(done).toBeVisible();
    await expect(mcp.getByRole('alert')).toHaveCount(0);
    expect(await currentToken()).not.toBe(original);
  });

  test('a new port is saved for every later start, and an impossible one is put back', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp, run, port } = controls(page);

    await port.fill('80');
    await port.blur();
    await expect(port).toHaveValue('47821');

    await port.fill('50999');
    await run.click();
    await expect(mcp).toContainText('Listening on http://127.0.0.1:50999/mcp');

    await page.reload();
    await waitForApp(page);
    await openMcpTab(page);
    await expect(mcp).toContainText('Listening on http://127.0.0.1:50999/mcp');
  });

  test('after a port is refused, one click starts the server on the port just typed', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp, run, port } = controls(page);
    await failCommand(page, 'mcp_http_start', 'Another program is using port 47821.');
    await run.click();
    await expect(mcp.getByRole('alert')).toContainText('Another program is using port 47821.');
    await failCommand(page, 'mcp_http_start', null);

    await port.fill('47822');
    await run.click();

    await expect(mcp).toContainText('Listening on http://127.0.0.1:47822/mcp');
    await expect(mcp.getByRole('alert')).toHaveCount(0);
  });

  test('a token that will not outlive this session is announced', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp } = controls(page);
    await expect(mcp).toContainText('Listening on');
    await expect(mcp).not.toContainText('OS keychain unavailable');

    await page.evaluate(() => window.__setMockMcpTokenPersisted!(false));

    await expect(mcp).toContainText('Your HTTP access token is temporary for this session', { timeout: 5_000 });
  });

  test('a rotation the keychain could not take warns that an earlier token may come back', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp } = controls(page);
    await expect(mcp).toContainText('Listening on');
    const rotate = async (saved: boolean) => {
      await page.evaluate((persisted) => window.__setMockMcpTokenPersisted!(persisted), saved);
      await mcp.getByRole('button', { name: 'Rotate token' }).click();
      await page.locator('.confirm-modal').getByRole('button', { name: 'Rotate token' }).click();
    };

    await rotate(false);

    const caveat = mcp.getByText('Token rotated for this session only.');
    await expect(caveat).toContainText('an earlier token, it works again the next time myOKR starts');
    await expect(caveat).not.toHaveCSS('color', 'rgb(16, 185, 129)'); // var(--color-success)

    await rotate(true);

    await expect(mcp).toContainText('Token rotated. Update any AI client');
    await expect(caveat).toHaveCount(0);
  });

  test('Codex gets TOML for the stdio proxy, which is all its config file takes', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({
      launch: {
        command: 'C:\\Program Files\\myOKR\\myokr-mcp-stdio.exe',
        args: [],
        env: { MYOKR_MCP_HTTP_PATH: 'C:\\Users\\Mai "An"\\mcp-http.json' },
      },
    }));
    await openMcpTab(page);
    const { mcp } = controls(page);
    await chooseClient(page, 'Claude Desktop');
    await chooseClient(page, 'Codex CLI');

    await mcp.getByRole('button', { name: 'Copy config' }).click();

    // `codex mcp get myokr` (0.154.0) reads this back with both paths intact.
    expect(await clipboard(page)).toBe([
      '[mcp_servers.myokr]',
      'command = "C:\\\\Program Files\\\\myOKR\\\\myokr-mcp-stdio.exe"',
      'args = []',
      '',
      '[mcp_servers.myokr.env]',
      'MYOKR_MCP_HTTP_PATH = "C:\\\\Users\\\\Mai \\"An\\"\\\\mcp-http.json"',
    ].join('\n'));
  });

  test('on Windows, Codex gets a command that Windows has to save the token', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({ platform: 'windows' }));
    await openMcpTab(page);
    const { mcp } = controls(page);
    await chooseClient(page, 'Codex CLI');

    await mcp.getByRole('button', { name: 'Copy', exact: true }).click();

    expect(await clipboard(page)).toMatch(/^setx MYOKR_MCP_TOKEN "[0-9a-f]{64}"$/);
  });

  test('Claude Desktop gets no argument with a space, which it breaks on Windows', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp } = controls(page);
    await chooseClient(page, 'Claude Desktop');
    await mcp.getByRole('tab', { name: 'HTTP URL (recommended)' }).click();

    await mcp.getByRole('button', { name: 'Copy config' }).click();

    // As in the README of mcp-remote: https://github.com/geelen/mcp-remote
    const { args, env } = JSON.parse(await clipboard(page)).mcpServers.myokr;
    expect(args).toEqual(['-y', 'mcp-remote', 'http://127.0.0.1:47821/mcp', '--header', 'Authorization:${AUTH_HEADER}']);
    expect(env.AUTH_HEADER).toMatch(/^Bearer [0-9a-f]{64}$/);
  });

  test('copying puts the token where the preview says, and tells whether there was one', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const { mcp } = controls(page);
    const help = mcp.locator('.mcp-copy-help');
    await expect(help).toHaveText(
      'Preview hides your real token. Copying puts it where the preview says <YOUR_TOKEN>.');
    const copied = async (button: 'Copy config' | 'Copy') => {
      await expect(help).not.toContainText('Copied');
      const preview = await mcp.locator('.mcp-config-preview').nth(button === 'Copy' ? 1 : 0).textContent();
      await mcp.getByRole('button', { name: button, exact: true }).click();
      const holdsToken = /[0-9a-f]{64}/.test(await clipboard(page));
      await expect(help).toHaveText(
        holdsToken ? 'Copied with your active access token.' : 'Copied. It holds no access token.');
      expect((await clipboard(page)).replace(/[0-9a-f]{64}/, '<YOUR_TOKEN>')).toBe(preview);
      return holdsToken;
    };

    expect(await copied('Copy config')).toBe(true);
    await chooseClient(page, 'Codex CLI');
    expect(await copied('Copy config')).toBe(false);
    expect(await copied('Copy')).toBe(true);
    await chooseClient(page, 'Claude Desktop');
    expect(await copied('Copy config')).toBe(false);
  });

  test('a stdio proxy that was missing is found by checking again', async ({ page }) => {
    await bootApp(page);
    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({ available: false }));
    await openMcpTab(page);
    const { mcp } = controls(page);
    await mcp.getByRole('tab', { name: 'Stdio proxy (Claude Desktop)' }).click();
    await expect(mcp.getByText('Stdio proxy missing', { exact: true })).toBeVisible();
    await expect(mcp.locator('.mcp-config-preview')).toHaveCount(0);

    await page.evaluate(() => window.__setMockMcpRuntimeInfo!({ available: true }));
    await mcp.getByRole('button', { name: 'Check again' }).click();

    await expect(mcp.getByText('Server available', { exact: true })).toBeVisible();
    await expect(mcp.locator('.mcp-config-preview')).toContainText('/MacOS/myokr-mcp-stdio');
  });

  test('Claude Desktop gets no config location until the platform is known', async ({ page }) => {
    await bootApp(page, { failures: { mcp_get_runtime_info: 99 } });
    await openMcpTab(page);
    const { mcp } = controls(page);
    await mcp.getByRole('combobox', { name: 'AI client preset' }).click();
    await page.locator('.sel-panel .sel-row', { hasText: 'Claude Desktop' }).click();
    await expect(mcp).toContainText('myOKR could not inspect its local MCP runtime.');
    await expect(mcp.locator('.mcp-preset-copy')).not.toContainText('claude_desktop_config.json');

    await page.evaluate(() => {
      window.__setMockMcpRuntimeInfo!({ platform: 'windows' });
      window.__mockMcpPrebootFailures = {};
    });
    await mcp.getByRole('button', { name: 'Check again' }).click();

    await expect(mcp.locator('.mcp-preset-copy')).toContainText('%APPDATA%\\Claude\\claude_desktop_config.json');
  });

  test('the time of the last request shows up while the tab stays open', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' } });
    await openMcpTab(page);
    const { mcp } = controls(page);
    await expect(mcp).toContainText('Waiting for a request');

    await page.evaluate(() => window.__dispatchMockMcpHttpRequest!({
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      readEnabled: true,
      deleteEnabled: false,
    }));

    await expect(mcp).toContainText('Last request at', { timeout: 5_000 });
  });

  test('defaults to HTTP URL mode, full valid JSON, masked token, and independent Read/Write/Delete switches', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);

    const mcp = page.locator('.mcp-settings');
    await expect(mcp.getByText('Server available', { exact: true })).toBeVisible();
    await expect(mcp).toContainText('Local MCP server stopped');
    // Rust has not asked the keychain for a token yet.
    await expect(mcp).not.toContainText('OS keychain unavailable');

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
    await expect(mcp).toContainText('Connection OK. 30 tools listed (12 ms).');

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
    await expect(mcp.locator('.mcp-config-preview').first()).toContainText('claude mcp add --transport http --scope local myokr');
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
    await expect(mcp.locator('.mcp-copy-help')).toHaveText('Could not copy: Clipboard is unavailable in this test.');
    await expect(mcp.getByRole('button', { name: 'Copied' })).toHaveCount(0);

    await failCommand(page, 'mcp_http_get_token', 'No random numbers in this test.');
    await mcp.getByRole('button', { name: 'Copy config' }).click();
    await expect(mcp.locator('.mcp-copy-help')).toHaveText('Could not copy: No random numbers in this test.');
    await mcp.getByRole('button', { name: 'Reveal' }).click();
    await expect(mcp).toContainText('Could not read the access token: No random numbers in this test.');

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

    await failCommand(page, 'mcp_http_get_token', null);
    await mcp.getByRole('button', { name: 'Copy token' }).click();
    await expect(mcp).toContainText('Could not copy: Clipboard is unavailable in this test.');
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
    const engineFiles: string[] = [];
    page.on('request', (request) => {
      if (/mcp-server\/src\/|modelcontextprotocol|\/zod\b/.test(request.url())) engineFiles.push(request.url());
    });
    await bootApp(page);
    expect(engineFiles).toEqual([]);

    // Opening AI & MCP defaults to Setup (catalog unmounted), and switching to Tools & prompts
    // + interacting with tabs/search keeps MCP SDK & Zod strictly unloaded.
    await openMcpTab(page);
    await expect(page.locator('#mcp-tools-catalog')).toHaveCount(0);
    await page.getByRole('button', { name: 'View tools' }).click();
    const catalog = page.locator('#mcp-tools-catalog');
    await expect(catalog).toBeVisible();
    await catalog.getByRole('button', { name: 'Prompts 3' }).click();
    await catalog.getByRole('textbox', { name: 'Filter MCP tools and prompts' }).fill('clone');
    await catalog.getByRole('button', { name: 'Search all tools & prompts' }).click();
    expect(engineFiles).toEqual([]);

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
    expect(engineFiles).not.toEqual([]);
  });

  test('shows live permission-aware tool counts across Setup and Tools & prompts sub-views', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    const summaryBar = mcp.locator('.mcp-tool-summary-bar');
    const subviewStatus = mcp.locator('.mcp-subview-status');

    // Defaults to Setup view with catalog unmounted and Client setup spanning full width.
    await expect(mcp.getByRole('tab', { name: 'Setup' })).toHaveAttribute('aria-selected', 'true');
    await expect(mcp.locator('#mcp-tools-catalog')).toHaveCount(0);
    await expect(summaryBar).toContainText('30 tools supported · 10 on start');
    await expect(summaryBar).toContainText('Read 10/10');
    await expect(summaryBar).toContainText('Write 0/14');
    await expect(summaryBar).toContainText('Delete 0/6');
    await expect(summaryBar).toContainText('Prompts 3/3');
    await expect(subviewStatus).toContainText('Stopped · 10 of 30 on start');
    await expect(mcp.locator('.mcp-access-list')).toContainText('all 30 MCP tools and 3 prompts');

    // Client setup spans full grid width with Copy URL + Copy config on one line,
    // and Local MCP server aligns flush at its bottom edge with How access works across desktop widths.
    for (const width of [1440, 1280, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      const rowBottomDelta = await page.evaluate(() => {
        const left = document.querySelector('[aria-labelledby="mcp-server-heading"]');
        const right = document.querySelector('[aria-labelledby="mcp-access-heading"]');
        if (!left || !right) return null;
        return Math.abs(Math.round(left.getBoundingClientRect().bottom - right.getBoundingClientRect().bottom));
      });
      expect(rowBottomDelta, `bottom edge parity at ${width}px`).toBe(0);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    const setupMetrics = await page.evaluate(() => {
      const grid = document.querySelector('.mcp-settings');
      const clientCard = document.querySelector('.mcp-client-setup-card');
      const copyUrl = [...document.querySelectorAll('.mcp-copy-actions button')].find((b) => b.textContent?.includes('Copy URL'));
      const copyCfg = [...document.querySelectorAll('.mcp-copy-actions button')].find((b) => b.textContent?.includes('Copy config'));
      const caption = document.querySelector('.mcp-config-head .mcp-config-caption');
      if (!grid || !clientCard || !copyUrl || !copyCfg || !caption) return null;
      return {
        gridWidth: Math.round(grid.getBoundingClientRect().width),
        clientCardWidth: Math.round(clientCard.getBoundingClientRect().width),
        captionY: Math.round(caption.getBoundingClientRect().y),
        copyUrlY: Math.round(copyUrl.getBoundingClientRect().y),
        copyCfgY: Math.round(copyCfg.getBoundingClientRect().y),
      };
    });
    expect(setupMetrics).not.toBeNull();
    expect(setupMetrics!.gridWidth).toBeGreaterThan(500);
    expect(setupMetrics!.clientCardWidth).toBe(setupMetrics!.gridWidth);
    expect(Math.abs(setupMetrics!.copyUrlY - setupMetrics!.copyCfgY)).toBeLessThanOrEqual(4);
    expect(Math.abs(setupMetrics!.captionY - setupMetrics!.copyCfgY)).toBeLessThanOrEqual(16);

    // All 4 permission switches AND the Local MCP server footer fit above the fold at 1280x800.
    const footerBox = await summaryBar.boundingBox();
    expect(footerBox).not.toBeNull();
    expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(800);

    // View tools switches to Tools & prompts anchored at scrollTop = 0 and focuses heading.
    await page.evaluate(() => {
      const main = document.querySelector('.app-main');
      if (main) main.scrollTop = 400;
    });
    expect(await page.evaluate(() => document.querySelector('.app-main')?.scrollTop ?? 0)).toBeGreaterThan(0);
    await summaryBar.getByRole('button', { name: 'View tools' }).click();
    const catalog = mcp.locator('#mcp-tools-catalog');
    await expect(catalog).toBeVisible();
    await expect(catalog.locator('#mcp-tools-heading')).toBeFocused();
    expect(await page.evaluate(() => document.querySelector('.app-main')?.scrollTop ?? -1)).toBe(0);
    await expect(catalog.getByRole('button', { name: 'All 30' })).toBeVisible();
    await expect(catalog.getByRole('button', { name: 'On start 10' })).toBeVisible();
    await expect(catalog.getByRole('button', { name: 'Read 10' })).toBeVisible();
    await expect(catalog.getByRole('button', { name: 'Write 14' })).toBeVisible();
    await expect(catalog.getByRole('button', { name: 'Delete 6' })).toBeVisible();
    await expect(catalog.getByRole('button', { name: 'Prompts 3' })).toBeVisible();

    // Manage permissions returns to Setup and focuses Local MCP server heading.
    await catalog.getByRole('button', { name: 'Manage permissions' }).click();
    await expect(mcp.locator('#mcp-server-heading')).toBeFocused();
    await expect(mcp.locator('#mcp-tools-catalog')).toHaveCount(0);

    // Keyboard ArrowRight/ArrowLeft/Home/End roves between Setup and Tools & prompts with zero dangling aria-controls.
    const setupTab = mcp.getByRole('tab', { name: 'Setup' });
    const toolsTab = mcp.getByRole('tab', { name: 'Tools & prompts' });
    await expect(setupTab).toHaveAttribute('aria-controls', 'mcp-view-panel-setup');
    expect(await toolsTab.getAttribute('aria-controls')).toBeNull();
    await setupTab.focus();
    await setupTab.press('ArrowRight');
    await expect(toolsTab).toHaveAttribute('aria-selected', 'true');
    await expect(toolsTab).toHaveAttribute('aria-controls', 'mcp-view-panel-tools');
    expect(await setupTab.getAttribute('aria-controls')).toBeNull();
    await expect(toolsTab).toBeFocused();
    await toolsTab.press('ArrowRight');
    await expect(setupTab).toHaveAttribute('aria-selected', 'true');
    await toolsTab.press('End');
    await expect(toolsTab).toHaveAttribute('aria-selected', 'true');
    await toolsTab.press('Home');
    await expect(setupTab).toHaveAttribute('aria-selected', 'true');
    await expect(setupTab).toBeFocused();

    // Start server -> Read 10/10 active.
    await controls(page).run.click();
    await expect(summaryBar).toContainText('10 of 30 tools active');
    await expect(subviewStatus).toContainText('10 of 30 tools active');

    // Staying on Active while stopping (via held command) holds 10 rows with zero 10->30->10 flash.
    await toolsTab.click();
    await catalog.getByRole('button', { name: 'Active 10' }).click();
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(10);
    await expect(catalog.locator('.mcp-sr-only[aria-live="polite"]')).toHaveText('Showing 10 of 30 tools');
    await setupTab.click();
    await page.evaluate(() => { window.__mockMcpHeldCommands = ['mcp_http_stop']; });
    await controls(page).run.click();
    await expect(summaryBar).toContainText('Stopping local MCP server...');
    await toolsTab.click();
    await expect(catalog.getByRole('button', { name: 'Stopping' })).toHaveAttribute('aria-pressed', 'true');
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(10);
    await expect(catalog.locator('.mcp-tool-state', { hasText: 'Stopping' })).toHaveCount(10);
    await page.evaluate(() => window.__releaseMockMcpCommands!());
    await expect(subviewStatus).toContainText('Stopped · 10 of 30 on start');
    await expect(catalog.getByRole('button', { name: 'On start 10' })).toHaveAttribute('aria-pressed', 'true');
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(10);

    // Start again, toggle Write ON -> 24, Delete ON -> 30, Read OFF -> 20 (Prompts 0/3).
    await setupTab.click();
    await controls(page).run.click();
    await expect(summaryBar).toContainText('10 of 30 tools active');
    await controls(page).edits.click();
    await expect(summaryBar).toContainText('24 of 30 tools active');
    await toolsTab.click();
    await expect(catalog.getByRole('button', { name: 'On start 24' })).toHaveCount(0);
    await expect(catalog.getByRole('button', { name: 'Active 24' })).toBeVisible();
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(24);
    await expect(catalog.locator('.mcp-sr-only[aria-live="polite"]')).toHaveText('Showing 24 of 30 tools');

    await setupTab.click();
    await controls(page).deletes.click();
    await expect(summaryBar).toContainText('30 of 30 tools active');
    await controls(page).reads.click();
    await expect(summaryBar).toContainText('20 of 30 tools active');
    await expect(summaryBar).toContainText('Read 0/10');
    await expect(summaryBar).toContainText('Prompts 0/3');

    await toolsTab.click();
    await expect(catalog).toContainText('Reads are off: active write tools return minimal ok/id receipts without returning stored data.');
    await catalog.getByRole('button', { name: 'Prompts 3' }).click();
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(3);
    await expect(catalog.locator('.mcp-tool-state', { hasText: 'Off' })).toHaveCount(3);
    expect(await catalog.locator('.mcp-tool-state').first().getAttribute('aria-label')).toBeNull();
    await expect(catalog.locator('.mcp-tool-state .mcp-sr-only').first()).toContainText('Allow AI reads');
  });

  test('shows starting state while launch auto-start waits on keychain', async ({ page }) => {
    await bootApp(page, {
      saved: { myokr_mcp_http_enabled: 'true', myokr_mcp_allow_read: 'true' },
      held: ['mcp_http_start'],
    });
    await openMcpTab(page);
    const { mcp } = controls(page);
    const summaryBar = mcp.locator('.mcp-tool-summary-bar');
    await expect(summaryBar).toContainText('Starting local MCP server · 10 of 30 tools pending');
    await mcp.getByRole('tab', { name: 'Tools & prompts' }).click();
    await expect(mcp.locator('#mcp-tools-catalog')).not.toContainText('Turn on Run local MCP server in Setup');
    await page.evaluate(() => window.__releaseMockMcpCommands!());
    await expect(mcp.locator('.mcp-subview-status')).toContainText('10 of 30 tools active');
  });

  test('hides Active/On start tab when server status is unavailable', async ({ page }) => {
    await bootApp(page, { failures: { mcp_http_status: 99 } });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    await expect(mcp.locator('.mcp-tool-summary-bar')).toContainText('Server status unavailable');
    await mcp.getByRole('tab', { name: 'Tools & prompts' }).click();
    await expect(mcp.locator('#mcp-tools-catalog').getByRole('button', { name: /^(Active|On start) / })).toHaveCount(0);
  });

  test('marks delete tools Unknown when bridge status fails while writes are enabled', async ({ page }) => {
    await bootApp(page, {
      saved: { myokr_mcp_http_enabled: 'true', myokr_mcp_bridge_enabled: 'true' },
      failures: { mcp_bridge_status: 99 },
    });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    await expect(mcp.locator('.mcp-tool-summary-bar')).toContainText('24+ of 30 tools active');
    await expect(mcp.locator('.mcp-tool-summary-bar')).toContainText('Delete ?/6');
    await mcp.getByRole('tab', { name: 'Tools & prompts' }).click();
    const catalog = mcp.locator('#mcp-tools-catalog');
    await expect(catalog).toContainText('Could not read write bridge status; delete tools are marked Unknown.');
    await catalog.getByRole('button', { name: 'Active 24+' }).click();
    await expect(catalog.locator('.mcp-tools-unknown-note')).toContainText('6 delete tools are not included');
    await catalog.getByRole('button', { name: 'Delete 6' }).click();
    await expect(catalog.locator('.mcp-tool-state', { hasText: 'Unknown' })).toHaveCount(6);
  });

  test('reports Delete 0/6 (not Unknown) when server is stopped and bridge status fails', async ({ page }) => {
    await bootApp(page, {
      saved: { myokr_mcp_bridge_enabled: 'true' },
      failures: { mcp_bridge_status: 99 },
    });
    await openMcpTab(page);
    const mcp = page.locator('.mcp-settings');
    await expect(mcp.locator('.mcp-tool-summary-bar')).toContainText('Delete 0/6');
    await expect(mcp.locator('.mcp-tool-summary-bar')).not.toContainText('Delete ?/6');
  });

  test('deduplicates unchanged status polls while still emitting real status changes', async ({ page }) => {
    await bootApp(page, { saved: { myokr_mcp_http_enabled: 'true' } });
    await openMcpTab(page);
    await expect(page.locator('.mcp-subview-status')).toContainText('10 of 30 tools active');

    const emissions = await page.evaluate(async () => {
      const controller = await import('/src/lib/mcp-bridge-controller.ts');
      let count = 0;
      const unsub = controller.subscribeMcpBridge(() => { count += 1; });
      await controller.refreshMcpBridgeStatus();
      await controller.refreshMcpBridgeStatus();
      await controller.refreshMcpBridgeStatus();
      const unchangedEmissions = count;

      await window.__dispatchMockMcpHttpRequest!({
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        readEnabled: true,
        deleteEnabled: false,
      });
      await controller.refreshMcpBridgeStatus();
      const afterChangeEmissions = count;

      // Repeated poll failures emit once on stale transition, then dedup identical failures.
      window.__setMockMcpCommandFailure!('mcp_http_status', 'Temporary failure.');
      await controller.refreshMcpBridgeStatus();
      await controller.refreshMcpBridgeStatus();
      const afterFailureEmissions = count;

      // Recovery back to clean status emits even though bridge/http payload matches prior good status.
      window.__setMockMcpCommandFailure!('mcp_http_status', null);
      await controller.refreshMcpBridgeStatus();
      const afterRecoveryEmissions = count;
      unsub();
      return { unchangedEmissions, afterChangeEmissions, afterFailureEmissions, afterRecoveryEmissions };
    });

    expect(emissions).toEqual({
      unchangedEmissions: 0,
      afterChangeEmissions: 1,
      afterFailureEmissions: 2,
      afterRecoveryEmissions: 3,
    });
  });

  test('supports cross-cutting prompt search, zero scroll-snap filtering, IME-safe Escape, and overflow-free responsive layout', async ({ page }) => {
    await bootApp(page);
    await openMcpTab(page);
    await page.getByRole('tab', { name: 'Tools & prompts' }).click();
    const catalog = page.locator('#mcp-tools-catalog');
    const search = catalog.getByRole('textbox', { name: 'Filter MCP tools and prompts' });

    // Cross-cutting search finds prompts right from default All 30 with singular grammar & scrollTop 0.
    await search.fill('plan-my-day');
    await expect(catalog.locator('.mcp-tools-group-title', { hasText: 'Built-in prompts' })).toBeVisible();
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(1);
    await expect(catalog.locator('.mcp-tool-name')).toHaveText('plan-my-day');
    await expect(catalog.locator('.mcp-sr-only[aria-live="polite"]')).toHaveText('Showing 0 tools and 1 prompt');
    expect(await page.evaluate(() => document.querySelector('.app-main')?.scrollTop ?? -1)).toBe(0);

    // Note search matches conditional delete-gate note.
    await search.fill('reset_auto');
    await expect(catalog.locator('.mcp-tool-row')).toHaveCount(1);
    await expect(catalog.locator('.mcp-tool-name')).toHaveText('focus_update_day_plan');

    // Narrow filter empty state offers one-click cross-filter recovery, keeps scrollTop 0, and restores focus.
    await catalog.getByRole('button', { name: 'Prompts 3' }).click();
    await search.fill('clone');
    await expect(catalog).toContainText('1 matching item found in other filters.');
    expect(await page.evaluate(() => document.querySelector('.app-main')?.scrollTop ?? -1)).toBe(0);
    await catalog.getByRole('button', { name: 'Search all tools & prompts' }).click();
    await expect(catalog.getByRole('button', { name: 'All 30' })).toHaveAttribute('aria-pressed', 'true');
    await expect(search).toBeFocused();
    await expect(catalog.locator('.mcp-tool-row').first()).toBeVisible();

    // IME-composing Escape (keyCode 229 and isComposing: true) must NOT clear search; regular Escape clears it.
    await search.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, keyCode: 229 }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
    });
    await expect(search).toHaveValue('clone');
    await search.press('Escape');
    await expect(search).toHaveValue('');

    // Query persists across Tools & prompts -> Setup -> Tools & prompts.
    await search.fill('weekly');
    await page.getByRole('tab', { name: 'Setup' }).click();
    await page.getByRole('tab', { name: 'Tools & prompts' }).click();
    await expect(search).toHaveValue('weekly');

    // Clear X button clears query and returns focus to the search input.
    await catalog.getByRole('button', { name: 'Clear tool filter' }).click();
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();

    // Zero horizontal overflow AND zero outer-document vertical scroll across viewports.
    // Regression guard: .mcp-sr-only must never escape .app-layout { overflow: hidden } to BODY.
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1024, height: 720 },
      { width: 820, height: 640 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      const overflow = await page.evaluate(() => {
        const main = document.querySelector('.app-main');
        const card = document.querySelector('#mcp-tools-catalog');
        if (!main || !card) return null;
        const escapedSr = [...document.querySelectorAll('.mcp-sr-only')].filter(
          (el) => (el as HTMLElement).offsetParent === document.body,
        ).length;
        return {
          docX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          docY: document.documentElement.scrollHeight - window.innerHeight,
          mainX: main.scrollWidth - main.clientWidth,
          cardX: card.scrollWidth - card.clientWidth,
          escapedSr,
        };
      });
      expect(overflow, `${viewport.width}x${viewport.height}`).toEqual({
        docX: 0,
        docY: 0,
        mainX: 0,
        cardX: 0,
        escapedSr: 0,
      });
    }

    // Scrolling to the bottom of the 30-tool list at desktop width keeps the sidebar pinned at y = 0.
    await page.setViewportSize({ width: 1280, height: 800 });
    const pinnedAfterBottomScroll = await page.evaluate(() => {
      const main = document.querySelector('.app-main');
      const sidebar = document.querySelector('.app-sidebar');
      if (!main || !sidebar) return null;
      main.scrollTop = main.scrollHeight;
      return {
        windowScrollY: window.scrollY,
        docScrollYOverflow: document.documentElement.scrollHeight - window.innerHeight,
        sidebarTop: Math.round(sidebar.getBoundingClientRect().top),
        sidebarHeight: Math.round(sidebar.getBoundingClientRect().height),
      };
    });
    expect(pinnedAfterBottomScroll).toEqual({
      windowScrollY: 0,
      docScrollYOverflow: 0,
      sidebarTop: 0,
      sidebarHeight: 800,
    });

    // Also verify Setup has zero horizontal overflow and zero outer vertical scroll at 390x844.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('tab', { name: 'Setup' }).click();
    const setupOverflow = await page.evaluate(() => {
      const main = document.querySelector('.app-main');
      const clientCard = document.querySelector('.mcp-client-setup-card');
      if (!main || !clientCard) return null;
      return {
        docX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        docY: document.documentElement.scrollHeight - window.innerHeight,
        mainX: main.scrollWidth - main.clientWidth,
        clientCardX: clientCard.scrollWidth - clientCard.clientWidth,
      };
    });
    expect(setupOverflow, 'Setup 390x844').toEqual({ docX: 0, docY: 0, mainX: 0, clientCardX: 0 });
  });
});
