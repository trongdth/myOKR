import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const crateDir = path.join(root, 'src-tauri', 'mcp-stdio');
const manifestPath = path.join(crateDir, 'Cargo.toml');
const outDir = path.join(root, 'src-tauri', 'binaries');

function hostTriple() {
  return execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim();
}

const host = hostTriple();
const triple = process.env.TAURI_ENV_TARGET_TRIPLE?.trim() || host;
const ext = triple.includes('windows') ? '.exe' : '';

const args = ['build', '--release', '--manifest-path', manifestPath];
if (triple !== host) {
  args.push('--target', triple);
}

const result = spawnSync('cargo', args, { cwd: root, stdio: 'inherit' });
if (result.error) {
  console.error(`Could not run cargo: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);

const builtPath = triple === host
  ? path.join(crateDir, 'target', 'release', `myokr-mcp-stdio${ext}`)
  : path.join(crateDir, 'target', triple, 'release', `myokr-mcp-stdio${ext}`);

if (!existsSync(builtPath) || statSync(builtPath).size === 0) {
  console.error(`Expected compiled binary not found: ${builtPath}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `myokr-mcp-stdio-${triple}${ext}`);
copyFileSync(builtPath, outFile);
if (!triple.includes('windows')) chmodSync(outFile, 0o755);

const kb = (statSync(outFile).size / 1024).toFixed(1);
console.log(`MCP stdio proxy ready: ${path.relative(root, outFile)} (${kb} KiB)`);
