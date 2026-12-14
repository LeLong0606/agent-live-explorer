import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outRoot = path.join(rootDir, 'release-artifacts');
const MAX_PACKAGE_ENTRIES = 120;

async function countEntries(dir) {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    total += 1;
    if (entry.isDirectory()) {
      total += await countEntries(path.join(dir, entry.name));
    }
  }
  return total;
}

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function main() {
  const manifest = JSON.parse(await fs.readFile(path.join(rootDir, 'orca-plugin.json'), 'utf8'));
  const version = manifest.version;
  const bundleName = `agent-live-explorer-v${version}`;
  const stageDir = path.join(outRoot, bundleName);

  // Verify dist/ exists before packaging
  await fs.access(path.join(rootDir, 'dist', 'worker.js'));
  await fs.access(path.join(rootDir, 'dist', 'panel.html'));

  await fs.rm(outRoot, { recursive: true, force: true });
  await fs.mkdir(path.join(stageDir, 'scripts'), { recursive: true });

  // Copy strictly whitelisted runtime + installer + OSS files (never node_modules/, .git/, plans/)
  const rootFiles = ['orca-plugin.json', 'package.json', 'install.bat', 'install.sh', 'README.md'];
  for (const optional of ['LICENSE', 'SECURITY.md', 'CHANGELOG.md']) {
    try {
      await fs.access(path.join(rootDir, optional));
      rootFiles.push(optional);
    } catch {
      // Optional file may not exist yet
    }
  }

  for (const file of rootFiles) {
    await fs.copyFile(path.join(rootDir, file), path.join(stageDir, file));
  }
  await fs.copyFile(
    path.join(rootDir, 'scripts', 'install.ps1'),
    path.join(stageDir, 'scripts', 'install.ps1')
  );
  await fs.cp(path.join(rootDir, 'dist'), path.join(stageDir, 'dist'), { recursive: true });

  if (process.platform !== 'win32') {
    await fs.chmod(path.join(stageDir, 'install.sh'), 0o755);
  }

  const totalEntries = await countEntries(stageDir);
  if (totalEntries > MAX_PACKAGE_ENTRIES) {
    throw new Error(
      `Release package has ${totalEntries} entries (limit ${MAX_PACKAGE_ENTRIES}). Check whitelist.`
    );
  }

  const produced = [];
  const zipPath = path.join(outRoot, `${bundleName}.zip`);
  const tarPath = path.join(outRoot, `${bundleName}.tar.gz`);

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'inherit' }
    );
    produced.push(zipPath);
  } else {
    execFileSync('zip', ['-r', '-q', zipPath, bundleName], { cwd: outRoot, stdio: 'inherit' });
    produced.push(zipPath);
    execFileSync('tar', ['-czf', tarPath, '-C', outRoot, bundleName], { stdio: 'inherit' });
    produced.push(tarPath);
  }

  const checksumLines = [];
  for (const artifact of produced) {
    const hash = await sha256File(artifact);
    checksumLines.push(`${hash}  ${path.basename(artifact)}`);
  }
  await fs.writeFile(path.join(outRoot, 'SHA256SUMS.txt'), checksumLines.join('\n') + '\n', 'utf8');

  console.log(
    `[package] Created clean release bundle (${totalEntries} entries): ${produced.map((p) => path.basename(p)).join(', ')}`
  );
}

main().catch((err) => {
  console.error('[package] Failed:', err);
  process.exit(1);
});
