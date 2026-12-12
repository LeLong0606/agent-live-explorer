import { build as viteBuild } from 'vite';
import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

async function main() {
  await fs.rm(distDir, { recursive: true, force: true });
  await fs.mkdir(distDir, { recursive: true });

  // 1. Build React HTML panel via Vite
  await viteBuild({
    configFile: path.join(rootDir, 'vite.config.ts'),
  });

  // 2. Build Node.js trusted worker via esbuild (ESM bundle)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/worker/index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile: path.join(distDir, 'worker.js'),
    external: ['fsevents'],
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
    sourcemap: false,
    minify: false,
  });

  console.log('[build] Built dist/panel.html and dist/worker.js successfully.');
}

main().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
