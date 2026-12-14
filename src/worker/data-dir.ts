import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_FOLDER = 'agent-live-explorer';
const POINTER_FILE = 'data-dir.json';

export function getDefaultDataDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.orca', 'plugin-data', APP_FOLDER);
}

export function getLegacyDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return path.join(base, APP_FOLDER);
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', APP_FOLDER);
  }
  const xdg = env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
  return path.join(xdg, APP_FOLDER);
}

export function readDataDirPointer(defaultDir: string = getDefaultDataDir()): string | null {
  try {
    const raw = fs.readFileSync(path.join(defaultDir, POINTER_FILE), 'utf8');
    const parsed = JSON.parse(raw) as { dataDir?: unknown };
    if (typeof parsed.dataDir === 'string' && parsed.dataDir.trim().length > 0) {
      return parsed.dataDir.trim();
    }
  } catch {
    // Missing or invalid pointer file
  }
  return null;
}

export function writeDataDirPointer(
  targetDir: string,
  defaultDir: string = getDefaultDataDir()
): void {
  try {
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultDir, POINTER_FILE),
      JSON.stringify({ dataDir: targetDir }, null, 2),
      'utf8'
    );
  } catch {
    // Best-effort pointer persistence
  }
}

export function resolveInitialDataDir(
  storageDataDir?: string,
  defaultDir: string = getDefaultDataDir(),
  legacyDir: string = getLegacyDataDir()
): string {
  if (storageDataDir && storageDataDir.trim().length > 0) {
    return storageDataDir.trim();
  }
  const pointed = readDataDirPointer(defaultDir);
  if (pointed) {
    return pointed;
  }
  const newDb = path.join(defaultDir, 'ale.db');
  const legacyDb = path.join(legacyDir, 'ale.db');
  if (!fs.existsSync(newDb) && fs.existsSync(legacyDb)) {
    try {
      fs.mkdirSync(defaultDir, { recursive: true });
      fs.copyFileSync(legacyDb, newDb);
    } catch {
      return legacyDir;
    }
  }
  return defaultDir;
}

const SYNC_SEGMENTS = ['onedrive', 'dropbox', 'icloud', 'mobile documents'];

export function detectSyncFolderWarning(dirPath: string): string | null {
  if (!dirPath) return null;
  const lower = dirPath.toLowerCase();
  for (const seg of SYNC_SEGMENTS) {
    if (lower.includes(seg)) {
      return `Warning: "${dirPath}" appears to be inside a cloud-synced folder (${seg}). Syncing SQLite WAL files can cause database corruption or locks.`;
    }
  }
  return null;
}
