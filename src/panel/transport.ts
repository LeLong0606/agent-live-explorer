import type {
  DeltaPanelEvent,
  DiffPayload,
  PluginSettings,
  WorkspaceSnapshot,
} from '../shared/types.ts';

export type TransportClient = {
  getSnapshot(): Promise<WorkspaceSnapshot>;
  getFileDiff(relPath: string, mode: 'focused' | 'full'): Promise<DiffPayload>;
  revealMaskedFile(relPath: string): Promise<void>;
  clearCompletedCommands(): Promise<void>;
  updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings>;
  killNativePopups(): Promise<number>;
  testNativePopup(): Promise<boolean>;
  openInEditor(relPath: string): Promise<{ opened: boolean; error?: string }>;
  revertFile(relPath: string): Promise<{ reverted: boolean; error?: string }>;
  onDelta(handler: (delta: DeltaPanelEvent) => void): () => void;
  onWorkspaceSwitched(handler: (snap: WorkspaceSnapshot) => void): () => void;
  onTheme(handler: (colorScheme: 'dark' | 'light') => void): () => void;
};

class OrcaTransport implements TransportClient {
  getSnapshot(): Promise<WorkspaceSnapshot> {
    return window.orca.plugin.request('getSnapshot');
  }

  getFileDiff(relPath: string, mode: 'focused' | 'full'): Promise<DiffPayload> {
    return window.orca.plugin.request('getFileDiff', { relPath, mode });
  }

  async revealMaskedFile(relPath: string): Promise<void> {
    await window.orca.plugin.request('revealMaskedFile', { relPath });
  }

  async clearCompletedCommands(): Promise<void> {
    await window.orca.plugin.request('clearCompletedCommands');
  }

  updateSettings(partial: Partial<PluginSettings>): Promise<PluginSettings> {
    return window.orca.plugin.request('updateSettings', partial);
  }

  async killNativePopups(): Promise<number> {
    const res = await window.orca.plugin.request('killNativePopups');
    return res.killed;
  }

  async testNativePopup(): Promise<boolean> {
    const res = await window.orca.plugin.request('testNativePopup');
    return res.spawned;
  }

  openInEditor(relPath: string): Promise<{ opened: boolean; error?: string }> {
    return window.orca.plugin.request('openInEditor', { path: relPath });
  }

  revertFile(relPath: string): Promise<{ reverted: boolean; error?: string }> {
    return window.orca.plugin.request('revertFile', { path: relPath });
  }

  onDelta(handler: (delta: DeltaPanelEvent) => void): () => void {
    const sub = window.orca.plugin.on('state:delta', handler);
    return () => sub.dispose();
  }

  onWorkspaceSwitched(handler: (snap: WorkspaceSnapshot) => void): () => void {
    const sub = window.orca.plugin.on('workspace:switched', handler);
    return () => sub.dispose();
  }

  onTheme(handler: (colorScheme: 'dark' | 'light') => void): () => void {
    const sub = window.orca.on('theme', (t) => handler(t.colorScheme));
    return () => sub.dispose();
  }
}

export function createTransport(): TransportClient {
  return new OrcaTransport();
}
