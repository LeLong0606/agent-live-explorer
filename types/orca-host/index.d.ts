// Minimal fallback Orca host typings for CI and fresh clones without local `.orca/types/`.

declare module 'orca/host' {
  import type { PluginPanelEvents, PluginRequests } from 'orca';

  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue };

  export type Disposable = { dispose(): void };
  export type HostApiVersion = { readonly major: number; readonly minor: number };
  export type HostSurface = 'worker' | 'panel' | 'editor';
  export type Undeclared<K extends string, T> = K extends keyof T ? never : K;

  export type PluginRequestInput<K extends keyof PluginRequests> = PluginRequests[K] extends {
    input: infer I;
  }
    ? I
    : never;

  export type PluginRequestOutput<K extends keyof PluginRequests> = PluginRequests[K] extends {
    output: infer O;
  }
    ? O
    : never;

  export type HostMethods = {
    'workspace.readContext': {
      params: Record<string, never> | undefined;
      result: {
        workspaceId?: string;
        branch: string;
        displayName: string;
        terminals: { id: string; title?: string }[];
      } | null;
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'workspace.list': {
      params: { includeStatus?: boolean } | undefined;
      result: {
        workspaces: {
          id: string;
          kind: 'worktree' | 'folder';
          name: string;
          project?: string | null;
          projectId?: string | null;
          path: string;
          branch: string | null;
          hostId: string | null;
        }[];
        truncated: boolean;
      };
      surfaces: 'worker';
    };
    'editor.open': {
      params: { workspaceId?: string; path: string; line?: number; column?: number };
      result: { ok: true };
      surfaces: 'worker';
    };
    'notifications.show': {
      params: { title: string; body?: string };
      result: { delivered: boolean };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'statusBar.update': {
      params: {
        id: string;
        text?: string;
        icon?: string;
        tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
        tooltip?: string;
        visible?: boolean;
      };
      result: { ok: true };
      surfaces: 'worker';
    };
  };

  export type HostMethodFor<S extends HostSurface> = {
    [K in keyof HostMethods]: S extends HostMethods[K]['surfaces'] ? K : never;
  }[keyof HostMethods];

  export type HostCallArgs<M extends keyof HostMethods> =
    undefined extends HostMethods[M]['params']
      ? [params?: HostMethods[M]['params']]
      : [params: HostMethods[M]['params']];

  export type HostResult<M extends keyof HostMethods> = HostMethods[M]['result'];

  export type HostApi<S extends HostSurface> = {
    call<M extends HostMethodFor<S>>(method: M, ...args: HostCallArgs<M>): Promise<HostResult<M>>;
    has(method: string): boolean;
  };

  export type PluginEvents = {
    'workspace.changed': {
      context: {
        workspaceId?: string;
        branch: string;
        displayName: string;
        terminals: { id: string; title?: string }[];
      } | null;
    };
    'agent.status.changed': {
      workspaceId: string | null;
      paneKey: string;
      terminalId?: string;
      title?: string;
      state: 'working' | 'blocked' | 'waiting' | 'done';
      receivedAt: number;
    };
  };

  export type PluginEventName = keyof PluginEvents;

  export type PluginHooks = {
    'agent.tool.before': {
      event: {
        agent: string;
        workspaceId: string | null;
        terminalId?: string;
        tool: string;
        input: JsonValue;
        callId?: string;
      };
      result: { deny: string };
    };
    'agent.tool.after': {
      event: {
        agent: string;
        workspaceId: string | null;
        terminalId?: string;
        tool: string;
        input: JsonValue;
        callId?: string;
        output?: JsonValue;
      };
      result: never;
    };
  };

  export type PluginHookName = keyof PluginHooks;

  export type StorageApi = {
    get(key: string): Promise<JsonValue | null>;
    set(key: string, value: JsonValue): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;
  };

  export type SettingsApi = {
    getAll(): Promise<Record<string, JsonValue>>;
    set(key: string, value: JsonValue): Promise<void>;
  };

  export type SecretsApi = {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };

  export type PluginBridgeApi = {
    request<K extends keyof PluginRequests>(
      name: K,
      ...args: undefined extends PluginRequestInput<K>
        ? [input?: PluginRequestInput<K>]
        : [input: PluginRequestInput<K>]
    ): Promise<PluginRequestOutput<K>>;
    on<K extends keyof PluginPanelEvents>(
      event: K,
      handler: (payload: PluginPanelEvents[K]) => void
    ): Disposable;
  };
}
