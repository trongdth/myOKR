import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, 'dist');

mkdirSync(outDir, { recursive: true });

for (const entry of ['index', 'sidecar']) {
  const outFile = path.join(outDir, `${entry}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(here, 'src', `${entry}.ts`)],
    outfile: outFile,
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    banner: {
      js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
    logLevel: 'info',
  });

  chmodSync(outFile, 0o755);
}
