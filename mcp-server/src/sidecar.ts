import { runCli } from './cli';

// A compiled single-file executable has no on-disk module path for the normal
// "is this the CLI entrypoint?" check. This entry is always the server itself.
void runCli().catch((err) => {
  console.error('[myokr-mcp] fatal startup error:', err);
  process.exit(1);
});
