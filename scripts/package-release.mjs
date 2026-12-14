import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outRoot = path.join(rootDir, 'release-artifacts');
const MAX_PACKAGE_ENTRIES = 120;

const TARGET_ALIASES = {
  'x86_64-pc-windows-msvc': { suffix: 'windows-x64', binName: 'ale-core.exe', isWin: true },
  'aarch64-apple-darwin': { suffix: 'macos-arm64', binName: 'ale-core', isWin: false },
  'x86_64-apple-darwin': { suffix: 'macos-x64', binName: 'ale-core', isWin: false },
  'x86_64-unknown-linux-musl': { suffix: 'linux-x64', binName: 'ale-core', isWin: false },
};

function parseArgs(argv) {
  let target = null;
  let binary = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target' && argv[i + 1]) target = argv[++i];
    else if (argv[i] === '--binary' && argv[i + 1]) binary = argv[++i];
  }
  return { target, binary };
}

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
  const { target, binary } = parseArgs(process.argv.slice(2));
  const targetMeta = target ? TARGET_ALIASES[target] : null;
  if (target && !targetMeta) {
    throw new Error(`Unsupported --target: ${target}`);
  }

  const manifest = JSON.parse(await fs.readFile(path.join(rootDir, 'orca-plugin.json'), 'utf8'));
  const version = manifest.version;
  const bundleName = targetMeta
    ? `agent-live-explorer-v${version}-${targetMeta.suffix}`
    : `agent-live-explorer-v${version}`;
  const stageDir = path.join(outRoot, bundleName);

  // Verify dist/ exists before packaging
  await fs.access(path.join(rootDir, 'dist', 'worker.js'));
  await fs.access(path.join(rootDir, 'dist', 'panel.html'));

  if (!binary) {
    await fs.rm(outRoot, { recursive: true, force: true });
  } else {
    await fs.rm(stageDir, { recursive: true, force: true });
  }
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

  if (binary) {
    const outBinName = targetMeta ? targetMeta.binName : path.basename(binary);
    for (const relDir of ['bin', path.join('dist', 'bin')]) {
      const binDestDir = path.join(stageDir, relDir);
      await fs.mkdir(binDestDir, { recursive: true });
      const binDest = path.join(binDestDir, outBinName);
      await fs.copyFile(path.resolve(rootDir, binary), binDest);
      if (process.platform !== 'win32' && (!targetMeta || !targetMeta.isWin)) {
        await fs.chmod(binDest, 0o755);
      }
    }
  }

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

  const checksumsPath = path.join(outRoot, 'SHA256SUMS.txt');
  const checksumLines = [];
  for (const artifact of produced) {
    const hash = await sha256File(artifact);
    checksumLines.push(`${hash}  ${path.basename(artifact)}`);
  }
  if (binary) {
    await fs.appendFile(checksumsPath, checksumLines.join('\n') + '\n', 'utf8');
  } else {
    await fs.writeFile(checksumsPath, checksumLines.join('\n') + '\n', 'utf8');
  }

  console.log(
    `[package] Created clean release bundle (${totalEntries} entries): ${produced.map((p) => path.basename(p)).join(', ')}`
  );
}

main().catch((err) => {
  console.error('[package] Failed:', err);
  process.exit(1);
});
