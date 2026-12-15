import os from 'node:os';
import path from 'node:path';

export const APP_IDENTIFIER = 'com.trongdth.myokr';
export const AUTOMERGE_FILENAME = 'myokr-data.automerge';

function expandTilde(input: string, homedir: string, pathImpl: typeof path.posix | typeof path.win32): string {
  if (input === '~') return homedir;
  if (input.startsWith('~/') || (pathImpl === path.win32 && input.startsWith('~\\'))) {
    return pathImpl.join(homedir, input.slice(2));
  }
  return input;
}

/**
 * Resolve the path to `myokr-data.automerge` across macOS, Windows, and Linux
 * matching Tauri v2's `BaseDirectory.AppData` for `com.trongdth.myokr`, with
 * optional `MYOKR_DATA_PATH` override.
 */
export function resolveDataPath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
  cwd: string = process.cwd(),
): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  const override = env.MYOKR_DATA_PATH?.trim();
  if (override) {
    const expanded = expandTilde(override, homedir, pathImpl);
    return pathImpl.isAbsolute(expanded)
      ? pathImpl.normalize(expanded)
      : pathImpl.resolve(cwd, expanded);
  }

  if (platform === 'darwin') {
    return pathImpl.join(homedir, 'Library', 'Application Support', APP_IDENTIFIER, AUTOMERGE_FILENAME);
  }

  if (platform === 'win32') {
    const appDataRaw = env.APPDATA?.trim();
    const baseDir = appDataRaw
      ? expandTilde(appDataRaw, homedir, pathImpl)
      : pathImpl.join(homedir, 'AppData', 'Roaming');
    return pathImpl.join(baseDir, APP_IDENTIFIER, AUTOMERGE_FILENAME);
  }

  const xdgRaw = env.XDG_DATA_HOME?.trim();
  const baseDir = xdgRaw && pathImpl.isAbsolute(xdgRaw)
    ? xdgRaw
    : pathImpl.join(homedir, '.local', 'share');
  return pathImpl.join(baseDir, APP_IDENTIFIER, AUTOMERGE_FILENAME);
}
