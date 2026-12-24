import { expect, test } from '@playwright/test';
import {
  buildEndpointUrl,
  buildFullStdioConfig,
  buildHttpMcpSnippet,
  buildMyokrConfigEntry,
  getMcpSetupPresets,
  TOKEN_PLACEHOLDER,
} from '../src/lib/mcp-setup-config';

test.describe('MCP setup config builder', () => {
  test('produces both merge-ready entry and valid standalone stdio JSON config', () => {
    const launch = {
      command: 'C:\\Program Files\\myOKR\\myokr-mcp.exe',
      args: [],
      env: {
        MYOKR_DATA_PATH: 'C:\\Users\\Mai "An"\\AppData\\Roaming\\com.trongdth.myokr\\myokr-data.automerge',
      },
    };

    const entry = buildMyokrConfigEntry(launch);
    expect(entry).not.toMatch(/^\s*\{/m);
    expect(entry).toContain('"myokr": {');
    expect(entry).not.toContain('"mcpServers"');
    expect(entry).not.toMatch(/token/i);
    const parsedEntry = JSON.parse(`{${entry}}`) as {
      myokr: { command: string; args: string[]; env: Record<string, string> };
    };
    expect(parsedEntry.myokr.command).toBe(launch.command);

    const full = buildFullStdioConfig(launch);
    const parsedFull = JSON.parse(full) as {
      mcpServers: { myokr: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(parsedFull.mcpServers.myokr.command).toBe(launch.command);
    expect(parsedFull.mcpServers.myokr.args).toEqual([]);
    expect(parsedFull.mcpServers.myokr.env.MYOKR_DATA_PATH).toContain('Mai "An"');

    const cleanProxy = buildFullStdioConfig({
      command: '/Applications/myOKR.app/Contents/MacOS/myokr-mcp-stdio',
      args: [],
      env: {},
    });
    const parsedProxy = JSON.parse(cleanProxy) as {
      mcpServers: { myokr: { command: string; args: string[]; env?: Record<string, string> } };
    };
    expect(parsedProxy.mcpServers.myokr.command).toBe('/Applications/myOKR.app/Contents/MacOS/myokr-mcp-stdio');
    expect(parsedProxy.mcpServers.myokr.env).toBeUndefined();
  });

  test('builds valid Streamable HTTP configs for Antigravity, Cursor, Claude Code, Codex, and Generic', () => {
    const url = 'http://127.0.0.1:47821/mcp';
    const token = 'abc123token';

    const ag = buildHttpMcpSnippet('antigravity', { url, token, useUrlToken: false, format: 'full', platform: 'macos' });
    const agJson = JSON.parse(ag.content) as {
      mcpServers: { myokr: { url: string; headers: Record<string, string> } };
    };
    expect(agJson.mcpServers.myokr.url).toBe(url);
    expect(agJson.mcpServers.myokr.headers.Authorization).toBe(`Bearer ${token}`);

    const cursor = buildHttpMcpSnippet('cursor', { url, token, useUrlToken: false, format: 'full', platform: 'macos' });
    const cursorJson = JSON.parse(cursor.content) as {
      mcpServers: { myokr: { url: string; headers: Record<string, string> } };
    };
    expect(cursorJson.mcpServers.myokr.url).toBe(url);

    const cc = buildHttpMcpSnippet('claude-code', { url, token, useUrlToken: false, format: 'full', platform: 'macos' });
    // The command to add refuses a name that is already there, as it is after a rotation.
    expect(cc.content.split('\n')).toEqual([
      'claude mcp remove --scope local myokr',
      'claude mcp add --transport http --scope local myokr "http://127.0.0.1:47821/mcp" --header "Authorization: Bearer abc123token"',
    ]);
    const ccJson = JSON.parse(cc.secondaryContent!) as {
      mcpServers: { myokr: { type: string; url: string; headers: Record<string, string> } };
    };
    expect(ccJson.mcpServers.myokr.type).toBe('http');

    const codex = buildHttpMcpSnippet('codex', { url, token, useUrlToken: false, format: 'full', platform: 'macos' });
    expect(codex.content).toContain('[mcp_servers.myokr]');
    expect(codex.content).toContain('bearer_token_env_var = "MYOKR_MCP_TOKEN"');
    expect(codex.secondaryContent).toBe(`export MYOKR_MCP_TOKEN="${token}"`);

    const genericUrlToken = buildHttpMcpSnippet('generic', { url, token, useUrlToken: true, format: 'full', platform: 'macos' });
    const gJson = JSON.parse(genericUrlToken.content) as {
      mcpServers: { myokr: { url: string; headers?: Record<string, string> } };
    };
    expect(gJson.mcpServers.myokr.url).toBe(`${url}?token=${token}`);
    expect(gJson.mcpServers.myokr.headers).toBeUndefined();

    expect(buildEndpointUrl(url, TOKEN_PLACEHOLDER, true)).toBe(`${url}?token=${TOKEN_PLACEHOLDER}`);
  });

  test('provides verified client guidance across platforms', () => {
    const mac = getMcpSetupPresets('macos');
    const windows = getMcpSetupPresets('windows');
    expect(mac.find((p) => p.id === 'claude-desktop')?.configLocation).toBe(
      '~/Library/Application Support/Claude/claude_desktop_config.json',
    );
    expect(windows.find((p) => p.id === 'claude-desktop')?.configLocation).toBe(
      '%APPDATA%\\Claude\\claude_desktop_config.json',
    );
    expect(mac.find((p) => p.id === 'antigravity')?.httpConfigLocation).toBe(
      '~/.gemini/config/mcp_config.json',
    );
    expect(mac.find((p) => p.id === 'cursor')?.httpConfigLocation).toBe('~/.cursor/mcp.json');
    expect(mac.find((p) => p.id === 'codex')?.httpConfigLocation).toBe('~/.codex/config.toml');
    expect(getMcpSetupPresets(null).find((p) => p.id === 'claude-desktop')?.configLocation).toBeNull();
  });
});
