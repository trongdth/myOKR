import { mcpStdout } from './stdio-guard';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pkg from '../package.json' with { type: 'json' };
import { runHttpCli } from './http';
import { createNodeMcpHost } from './node-host';
import { createMyOkrMcpServer } from './server';

export async function startStdioServer(): Promise<void> {
  const server = createMyOkrMcpServer(createNodeMcpHost());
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

function parseHttpPort(args: string[]): number {
  const idx = args.indexOf('--port');
  if (idx === -1) return 0;
  const raw = args[idx + 1];
  const parsed = raw !== undefined ? Number(raw) : NaN;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid --port value: ${raw ?? '(missing)'}`);
  }
  return parsed;
}

export async function runCli(args: string[] = process.argv.slice(2)): Promise<void> {
  if (args.includes('--version') || args.includes('-v')) {
    mcpStdout.write(`${pkg.version}\n`, () => process.exit(0));
  } else if (args.includes('--help') || args.includes('-h')) {
    mcpStdout.write(
      `myokr-mcp ${pkg.version} — Local MCP server for myOKR (stdio or internal --http mode).\n`
      + `Flags: --http [--port <n>] (reads {"internalToken":"..."} handshake from stdin)\n`
      + `Env: MYOKR_DATA_PATH (optional override for myokr-data.automerge path)\n`
      + `     MYOKR_BRIDGE_PATH (optional override for mcp-bridge.json path)\n`,
      () => process.exit(0),
    );
  } else if (args.includes('--http')) {
    await runHttpCli(parseHttpPort(args), (line) => {
      mcpStdout.write(line);
    });
  } else {
    await startStdioServer();
  }
}
