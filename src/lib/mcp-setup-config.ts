export interface McpLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export type McpSetupMode = 'http' | 'stdio';
export type McpConfigFormat = 'full' | 'entry';
export type McpSetupPresetId =
  | 'antigravity'
  | 'cursor'
  | 'claude-code'
  | 'codex'
  | 'claude-desktop'
  | 'generic';

export const TOKEN_PLACEHOLDER = '<YOUR_TOKEN>';

export interface McpSetupPreset {
  id: McpSetupPresetId;
  label: string;
  instructions: string;
  httpInstructions: string;
  configLocation: string | null;
  httpConfigLocation: string | null;
  docsUrl: string | null;
  prefersStdio?: boolean;
}

export interface McpGeneratedSnippet {
  caption: string;
  language: 'json' | 'toml' | 'sh';
  content: string;
  secondaryCaption?: string;
  secondaryLanguage?: 'json' | 'sh';
  secondaryContent?: string;
}

function claudeConfigLocation(platform: string | null): string | null {
  if (platform === 'windows') return '%APPDATA%\\Claude\\claude_desktop_config.json';
  if (platform === 'linux') return '~/.config/Claude/claude_desktop_config.json';
  if (platform === 'macos') return '~/Library/Application Support/Claude/claude_desktop_config.json';
  return null;
}

/**
 * Client locations and instructions are read-only guidance for the user. The
 * app never edits these files.
 * - Google Antigravity: https://antigravity.google/docs/mcp/ (~/.gemini/config/mcp_config.json)
 * - Cursor: https://cursor.com/docs/context/mcp (~/.cursor/mcp.json)
 * - Claude Code: https://docs.anthropic.com/en/docs/claude-code/mcp
 * - Codex CLI: https://developers.openai.com/codex/mcp (~/.codex/config.toml)
 * - Claude Desktop: https://modelcontextprotocol.io/quickstart/user
 */
export function getMcpSetupPresets(platform: string | null): McpSetupPreset[] {
  return [
    {
      id: 'antigravity',
      label: 'Google Antigravity',
      instructions:
        'Open ~/.gemini/config/mcp_config.json (or use Copy Config File Path in Antigravity), paste or merge inside mcpServers, and reload.',
      httpInstructions:
        'Paste this Streamable HTTP config into ~/.gemini/config/mcp_config.json (keeping any existing servers), then reload MCP Servers.',
      configLocation: '~/.gemini/config/mcp_config.json',
      httpConfigLocation: '~/.gemini/config/mcp_config.json',
      docsUrl: 'https://antigravity.google/docs/mcp/',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      instructions:
        'Open Cursor MCP settings and add a custom stdio server, or merge this entry inside mcpServers, then reload.',
      httpInstructions:
        'Add this Streamable HTTP server inside Cursor MCP settings or ~/.cursor/mcp.json (keeping any existing servers), then reload.',
      configLocation: null,
      httpConfigLocation: '~/.cursor/mcp.json',
      docsUrl: 'https://cursor.com/docs/context/mcp',
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      instructions:
        'Add this stdio entry inside .mcp.json or ~/.claude.json under mcpServers, keeping your other servers.',
      httpInstructions:
        'Run both commands in your terminal, in the folder where you use Claude Code. The first one clears an earlier setup and fails if there is none. Or add the JSON block below to .mcp.json or ~/.claude.json.',
      configLocation: '~/.claude.json',
      httpConfigLocation: '.mcp.json or ~/.claude.json',
      docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/mcp',
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      instructions:
        'Configure myokr as a stdio server in ~/.codex/config.toml, or switch to HTTP URL mode (recommended).',
      httpInstructions:
        'Add this block to ~/.codex/config.toml and export MYOKR_MCP_TOKEN in your shell before running codex.',
      configLocation: '~/.codex/config.toml',
      httpConfigLocation: '~/.codex/config.toml',
      docsUrl: 'https://developers.openai.com/codex/mcp',
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      instructions:
        'Open Settings > Developer > Edit Config, paste or merge inside mcpServers, keep your other servers, and restart Claude Desktop.',
      httpInstructions:
        'Claude Desktop config files expect stdio commands (Connectors UI uses OAuth HTTPS). Use the bundled stdio proxy for zero-Node setup, or bridge via mcp-remote below.',
      configLocation: claudeConfigLocation(platform),
      httpConfigLocation: claudeConfigLocation(platform),
      docsUrl: 'https://modelcontextprotocol.io/quickstart/user',
      prefersStdio: true,
    },
    {
      id: 'generic',
      label: 'Generic MCP JSON',
      instructions:
        'Paste or merge inside the top-level mcpServers object in your client config. Keep your other servers, then restart the client.',
      httpInstructions:
        'Paste this Streamable HTTP config inside your client config (or toggle URL query token below if your client cannot send HTTP headers).',
      configLocation: null,
      httpConfigLocation: null,
      docsUrl: null,
    },
  ];
}

export function buildEndpointUrl(baseUrl: string, token: string, useUrlToken: boolean): string {
  if (!useUrlToken) return baseUrl;
  const sep = baseUrl.includes('?') ? '&' : '?';
  const encoded = token === TOKEN_PLACEHOLDER ? TOKEN_PLACEHOLDER : encodeURIComponent(token);
  return `${baseUrl}${sep}token=${encoded}`;
}

function stripOuterBraces(obj: Record<string, unknown>): string {
  const pretty = JSON.stringify(obj, null, 2);
  const lines = pretty.split('\n').slice(1, -1);
  return lines.map((line) => line.slice(2)).join('\n');
}

function stdioEntryObject(launch: McpLaunchSpec): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    command: launch.command,
    args: [...launch.args],
  };
  if (Object.keys(launch.env).length > 0) {
    entry.env = { ...launch.env };
  }
  return entry;
}

/**
 * Returns one merge-ready `"myokr": { ... }` entry without outer braces.
 */
export function buildMyokrConfigEntry(launch: McpLaunchSpec): string {
  return stripOuterBraces({
    myokr: stdioEntryObject(launch),
  });
}

/**
 * Returns a complete, standalone valid JSON config wrapping `"myokr"` under `"mcpServers"`.
 */
export function buildFullStdioConfig(launch: McpLaunchSpec): string {
  return JSON.stringify(
    {
      mcpServers: {
        myokr: stdioEntryObject(launch),
      },
    },
    null,
    2,
  );
}

/** Codex refuses to start if its config holds JSON. A JSON string is a valid TOML string. */
function codexStdioConfig(launch: McpLaunchSpec): string {
  const lines = [
    '[mcp_servers.myokr]',
    `command = ${JSON.stringify(launch.command)}`,
    `args = ${JSON.stringify(launch.args)}`,
  ];
  const env = Object.entries(launch.env);
  if (env.length > 0) {
    lines.push('', '[mcp_servers.myokr.env]', ...env.map(([key, value]) => `${key} = ${JSON.stringify(value)}`));
  }
  return lines.join('\n');
}

export function buildStdioMcpSnippet(
  presetId: McpSetupPresetId,
  launch: McpLaunchSpec,
  format: McpConfigFormat,
): McpGeneratedSnippet {
  if (presetId === 'codex') {
    return {
      caption: 'Add to ~/.codex/config.toml',
      language: 'toml',
      content: codexStdioConfig(launch),
    };
  }
  if (format === 'entry') {
    return {
      caption: 'Merge this entry inside mcpServers',
      language: 'json',
      content: buildMyokrConfigEntry(launch),
    };
  }
  return {
    caption: 'Complete MCP JSON config (ready for an empty file)',
    language: 'json',
    content: buildFullStdioConfig(launch),
  };
}

export function buildHttpMcpSnippet(
  presetId: McpSetupPresetId,
  opts: {
    url: string;
    token: string;
    useUrlToken: boolean;
    format: McpConfigFormat;
    platform: string | null;
  },
): McpGeneratedSnippet {
  const { url, token, useUrlToken, format, platform } = opts;
  const endpointUrl = buildEndpointUrl(url, token, useUrlToken);

  if (presetId === 'claude-code') {
    const header = useUrlToken ? '' : ` --header "Authorization: Bearer ${token}"`;
    // `add` refuses a name that is already there, as it is after a rotation.
    const cli = 'claude mcp remove --scope local myokr\n'
      + `claude mcp add --transport http --scope local myokr "${endpointUrl}"${header}`;
    const serverDef = useUrlToken
      ? { type: 'http', url: endpointUrl }
      : { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
    const jsonText =
      format === 'entry'
        ? stripOuterBraces({ myokr: serverDef })
        : JSON.stringify({ mcpServers: { myokr: serverDef } }, null, 2);
    return {
      caption: 'Run in terminal (Claude Code)',
      language: 'sh',
      content: cli,
      secondaryCaption: format === 'entry' ? 'Or merge inside mcpServers' : 'Or save as .mcp.json',
      secondaryLanguage: 'json',
      secondaryContent: jsonText,
    };
  }

  if (presetId === 'codex') {
    if (useUrlToken) {
      return {
        caption: 'Add to ~/.codex/config.toml',
        language: 'toml',
        content: `[mcp_servers.myokr]\nurl = "${endpointUrl}"`,
      };
    }
    return {
      caption: 'Add to ~/.codex/config.toml',
      language: 'toml',
      content: `[mcp_servers.myokr]\nurl = "${url}"\nbearer_token_env_var = "MYOKR_MCP_TOKEN"`,
      ...(platform === 'windows'
        ? {
            secondaryCaption: 'Run once to save the token, then open a new terminal',
            secondaryContent: `setx MYOKR_MCP_TOKEN "${token}"`,
          }
        : {
            secondaryCaption: 'Export token in your shell profile',
            secondaryContent: `export MYOKR_MCP_TOKEN="${token}"`,
          }),
      secondaryLanguage: 'sh',
    };
  }

  if (presetId === 'claude-desktop') {
    // Claude Desktop on Windows breaks an argument with a space, so the whole header
    // value is in env: https://github.com/geelen/mcp-remote#custom-headers
    const args = useUrlToken
      ? ['-y', 'mcp-remote', endpointUrl]
      : ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'];
    const serverDef = useUrlToken
      ? { command: 'npx', args }
      : { command: 'npx', args, env: { AUTH_HEADER: `Bearer ${token}` } };
    return {
      caption:
        format === 'entry'
          ? 'Alternative via mcp-remote (merge inside mcpServers)'
          : 'Alternative via mcp-remote (requires Node/npx)',
      language: 'json',
      content:
        format === 'entry'
          ? stripOuterBraces({ myokr: serverDef })
          : JSON.stringify({ mcpServers: { myokr: serverDef } }, null, 2),
    };
  }

  const serverDef = useUrlToken
    ? { url: endpointUrl }
    : { url, headers: { Authorization: `Bearer ${token}` } };

  if (format === 'entry') {
    return {
      caption: 'Merge this entry inside mcpServers',
      language: 'json',
      content: stripOuterBraces({ myokr: serverDef }),
    };
  }
  return {
    caption: 'Complete MCP JSON config (ready for an empty file)',
    language: 'json',
    content: JSON.stringify({ mcpServers: { myokr: serverDef } }, null, 2),
  };
}
