import { mcpStdout } from './stdio-guard';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pkg from '../package.json' with { type: 'json' };
import { createMyOkrMcpServer } from './server';

export async function startStdioServer(): Promise<void> {
  const server = createMyOkrMcpServer();
  const transport = new StdioServerTransport(process.stdin, mcpStdout);

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    try {
      await server.close();
    } catch {
      // ignore close errors during exit
    }
  };

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.stdin.once('end', () => {
    void shutdown();
  });
  process.stdin.once('close', () => {
    void shutdown();
  });

  await server.connect(transport);
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = fs.realpathSync.native(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync.native(entry);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  const args = process.argv.slice(2);
  if (args.includes('--version') || args.includes('-v')) {
    mcpStdout.write(`${pkg.version}\n`, () => process.exit(0));
  } else if (args.includes('--help') || args.includes('-h')) {
    mcpStdout.write(
      `myokr-mcp ${pkg.version} — Local read-only MCP server for myOKR over stdio.\n`
      + `Env: MYOKR_DATA_PATH (optional override for myokr-data.automerge path)\n`,
      () => process.exit(0),
    );
  } else {
    startStdioServer().catch((err) => {
      console.error('[myokr-mcp] fatal startup error:', err);
      process.exit(1);
    });
  }
}
