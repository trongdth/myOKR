import { expect, test } from '@playwright/test';
import { buildMyokrConfigEntry, getMcpSetupPresets } from '../src/lib/mcp-setup-config';

test.describe('MCP setup config builder', () => {
  test('produces a merge-ready entry with the exact launch spec', () => {
    const entry = buildMyokrConfigEntry({
      command: 'C:\\Program Files\\myOKR\\myokr-mcp.exe',
      args: [],
      env: {
        MYOKR_DATA_PATH: 'C:\\Users\\Mai "An"\\AppData\\Roaming\\com.trongdth.myokr\\myokr-data.automerge',
      },
    });

    expect(entry).not.toMatch(/^\s*\{/m);
    expect(entry).toContain('"myokr": {');
    expect(entry).not.toContain('"mcpServers"');
    expect(entry).not.toMatch(/token/i);
    const parsed = JSON.parse(`{${entry}}`) as {
      myokr: { command: string; args: string[]; env: Record<string, string> };
    };
    expect(parsed.myokr.command).toBe('C:\\Program Files\\myOKR\\myokr-mcp.exe');
    expect(parsed.myokr.args).toEqual([]);
    expect(parsed.myokr.env.MYOKR_DATA_PATH).toContain('Mai "An"');
    expect(parsed.myokr).not.toHaveProperty('token');
  });

  test('provides verified client guidance without inventing Cursor file paths', () => {
    const mac = getMcpSetupPresets('macos');
    const windows = getMcpSetupPresets('windows');
    const claudeMac = mac.find((preset) => preset.id === 'claude-desktop');
    const claudeWindows = windows.find((preset) => preset.id === 'claude-desktop');
    const antigravity = mac.find((preset) => preset.id === 'antigravity');
    const cursor = mac.find((preset) => preset.id === 'cursor');

    expect(claudeMac?.configLocation).toBe('~/Library/Application Support/Claude/claude_desktop_config.json');
    expect(claudeWindows?.configLocation).toBe('%APPDATA%\\Claude\\claude_desktop_config.json');
    expect(antigravity?.configLocation).toBe('~/.gemini/config/mcp_config.json');
    expect(antigravity?.instructions).toContain('mcpServers');
    expect(cursor?.configLocation).toBeNull();
    expect(cursor?.instructions).toContain('mcpServers');
    expect(mac.find((preset) => preset.id === 'generic')?.configLocation).toBeNull();
  });

  test('does not show a platform-specific location while the platform is unknown', () => {
    const presets = getMcpSetupPresets(null);
    const claude = presets.find((preset) => preset.id === 'claude-desktop');

    expect(claude?.configLocation).toBeNull();
  });
});
