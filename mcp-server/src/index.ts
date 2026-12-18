import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCli } from './cli';

export { runCli, startStdioServer } from './cli';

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
  void runCli().catch((err) => {
    console.error('[myokr-mcp] fatal startup error:', err);
    process.exit(1);
  });
}
