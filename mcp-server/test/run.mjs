import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const testFiles = readdirSync(testDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => path.join(testDir, f));

if (testFiles.length === 0) {
  console.error('No *.test.ts files found in', testDir);
  process.exit(1);
}

// Keep compiled ESM test bundles under node_modules/.cache so Node resolves
// workspace bare imports (automerge, mcp sdk, zod) while remaining gitignored.
const cacheRoot = path.resolve(testDir, '../../node_modules/.cache');
mkdirSync(cacheRoot, { recursive: true });
const tmpDir = mkdtempSync(path.join(cacheRoot, 'myokr-mcp-tests-'));

try {
  // Always rebuild dist/index.mjs from current source so E2E stdio tests
  // work on clean checkouts and never validate a stale bundle.
  const buildResult = spawnSync(process.execPath, [path.resolve(testDir, '../build.mjs')], {
    stdio: 'inherit',
    env: process.env,
  });
  if (buildResult.status !== 0) {
    process.exit(buildResult.status ?? 1);
  }

  await esbuild.build({
    entryPoints: testFiles,
    outdir: tmpDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'external',
    outExtension: { '.js': '.mjs' },
  });

  const compiled = readdirSync(tmpDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
    .map((f) => path.join(tmpDir, f));

  const result = spawnSync(process.execPath, ['--test', ...compiled], {
    stdio: 'inherit',
    env: process.env,
  });

  process.exit(result.status ?? 1);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
