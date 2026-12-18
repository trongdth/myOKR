import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sidecarExtensionForTriple } from './mcp-sidecar-target.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'mcp-server', 'dist', 'sidecar.mjs');
const outDir = path.join(root, 'src-tauri', 'binaries');

if (!existsSync(entry)) {
  console.error(`MCP sidecar entry not found: ${entry}. Run "npm run mcp:build" first.`);
  process.exit(1);
}

function hostTriple() {
  try {
    return execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function hostTripleFromNode() {
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : '';
  if (!arch) return '';
  if (process.platform === 'darwin') return `${arch}-apple-darwin`;
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`;
  if (process.platform === 'linux') return `${arch}-unknown-linux-gnu`;
  return '';
}

function bunTarget(triple) {
  const arch = triple.startsWith('aarch64') || triple.startsWith('arm64')
    ? 'arm64'
    : triple.startsWith('x86_64') || triple.startsWith('amd64')
      ? 'x64'
      : null;
  const os = triple.includes('apple-darwin')
    ? 'darwin'
    : triple.includes('windows')
      ? 'windows'
      : triple.includes('linux')
        ? 'linux'
        : null;
  return arch && os ? `bun-${os}-${arch}` : null;
}

const host = hostTriple() || hostTripleFromNode();
const triple = process.env.TAURI_ENV_TARGET_TRIPLE?.trim() || host;
if (!triple) {
  console.error('Could not determine the Tauri target triple (set TAURI_ENV_TARGET_TRIPLE or install rustc).');
  process.exit(1);
}

const extension = sidecarExtensionForTriple(triple);
const outFile = path.join(outDir, `myokr-mcp-${triple}${extension}`);
mkdirSync(outDir, { recursive: true });

const args = ['build', '--compile', entry, '--outfile', outFile];
if (triple !== host) {
  const target = bunTarget(triple);
  if (!target) {
    console.error(`Unsupported Bun sidecar target triple: ${triple}`);
    process.exit(1);
  }
  args.push(`--target=${target}`);
}

const result = spawnSync(process.env.BUN_BIN?.trim() || 'bun', args, {
  cwd: root,
  stdio: 'inherit',
});
if (result.error) {
  console.error(`Could not run Bun. Install Bun or set BUN_BIN. ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);

if (!existsSync(outFile) || statSync(outFile).size === 0) {
  console.error(`MCP sidecar was not produced: ${outFile}`);
  process.exit(1);
}
if (process.platform !== 'win32') chmodSync(outFile, 0o755);
console.log(`MCP sidecar ready: ${path.relative(root, outFile)}`);
