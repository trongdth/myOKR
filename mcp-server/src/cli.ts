import { mcpStdout } from './stdio-guard';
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

export async function runCli(args: string[] = process.argv.slice(2)): Promise<void> {
  if (args.includes('--version') || args.includes('-v')) {
    mcpStdout.write(`${pkg.version}\n`, () => process.exit(0));
  } else if (args.includes('--help') || args.includes('-h')) {
    mcpStdout.write(
      `myokr-mcp ${pkg.version} — Local read-only MCP server for myOKR over stdio.\n`
      + `Env: MYOKR_DATA_PATH (optional override for myokr-data.automerge path)\n`,
      () => process.exit(0),
    );
  } else {
    await startStdioServer();
  }
}
