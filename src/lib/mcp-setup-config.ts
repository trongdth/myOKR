export interface McpLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export type McpSetupPresetId = 'claude-desktop' | 'cursor' | 'antigravity' | 'generic';

export interface McpSetupPreset {
  id: McpSetupPresetId;
  label: string;
  instructions: string;
  configLocation: string | null;
  docsUrl: string | null;
}

function claudeConfigLocation(platform: string | null): string | null {
  if (platform === 'windows') return '%APPDATA%\\Claude\\claude_desktop_config.json';
  if (platform === 'linux') return '~/.config/Claude/claude_desktop_config.json';
  if (platform === 'macos') return '~/Library/Application Support/Claude/claude_desktop_config.json';
  return null;
}

/**
 * Client locations and instructions are read-only guidance for the user. The
 * app never edits these files. Claude Desktop and Antigravity file locations
 * were checked against their documentation on 2026-12-17:
 * - Claude Desktop: https://modelcontextprotocol.io/quickstart/user
 * - Google Antigravity: https://antigravity.google/docs/mcp/
 * Cursor's public documentation currently redirects to a different product
 * surface, so Cursor intentionally gets settings-UI guidance and no guessed
 * local file path.
 */
export function getMcpSetupPresets(platform: string | null): McpSetupPreset[] {
  return [
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      instructions:
        'Open Settings > Developer > Edit Config, then merge this entry inside mcpServers. Keep your other servers and fully restart Claude Desktop.',
      configLocation: claudeConfigLocation(platform),
      docsUrl: 'https://modelcontextprotocol.io/quickstart/user',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      instructions:
        'Open Cursor\'s MCP settings and add a custom stdio server. If it shows a JSON config, merge this entry inside mcpServers, keep your other servers, then reload.',
      configLocation: null,
      docsUrl: 'https://cursor.com/docs/context/mcp',
    },
    {
      id: 'antigravity',
      label: 'Google Antigravity',
      instructions:
        'Open the MCP config file or use Copy Config File Path in Antigravity, then merge this entry inside mcpServers. Keep your other servers and reload the server.',
      configLocation: '~/.gemini/config/mcp_config.json',
      docsUrl: 'https://antigravity.google/docs/mcp/',
    },
    {
      id: 'generic',
      label: 'Generic MCP JSON',
      instructions:
        'Merge this entry inside the top-level mcpServers object in your client\'s MCP config. Keep your other servers, then restart the client.',
      configLocation: null,
      docsUrl: null,
    },
  ];
}

/**
 * The clipboard receives one named MCP server entry, not a complete config
 * file. That keeps every existing server in the user's file intact.
 */
export function buildMyokrConfigEntry(launch: McpLaunchSpec): string {
  const config = {
    myokr: {
      command: launch.command,
      args: [...launch.args],
      env: { ...launch.env },
    },
  };
  const pretty = JSON.stringify(config, null, 2);
  const lines = pretty.split('\n').slice(1, -1);
  return lines.map((line) => line.slice(2)).join('\n');
}
