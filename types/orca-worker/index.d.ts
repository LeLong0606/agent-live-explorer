// Minimal fallback Orca worker typings for CI and fresh clones without local `.orca/types/`.

declare module 'orca/worker' {
  import type {
    Disposable,
    HostApi,
    HostApiVersion,
    JsonValue,
    PluginEventName,
    PluginEvents,
    PluginHookName,
    PluginHooks,
    PluginRequestInput,
    PluginRequestOutput,
    SecretsApi,
    SettingsApi,
    StorageApi,
    Undeclared,
  } from 'orca/host';
  import type { PluginPanelEvents, PluginRequests } from 'orca';

  export type {
    Disposable,
    JsonValue,
    PluginEventName,
    PluginEvents,
    PluginHookName,
    PluginHooks,
  } from 'orca/host';

  export type CommandContext = { signal: AbortSignal };
  export type PanelCaller = { id: string; surface: 'panel' | 'editor'; contributionId: string };
  export type PanelRequestContext = { panel: PanelCaller; signal: AbortSignal };

  export type PanelsApi = {
    handle<K extends keyof PluginRequests>(
      name: K,
      handler: (
        input: PluginRequestInput<K>,
        context: PanelRequestContext
      ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
    ): Disposable;
    handle<N extends string>(
      name: Undeclared<N, PluginRequests>,
      handler: (input: JsonValue | undefined, context: PanelRequestContext) => unknown
    ): Disposable;
    post<K extends keyof PluginPanelEvents>(
      event: K,
      payload: PluginPanelEvents[K],
      options?: { panel?: string }
    ): void;
    post<N extends string>(
      event: Undeclared<N, PluginPanelEvents>,
      payload?: JsonValue,
      options?: { panel?: string }
    ): void;
  };

  const hookContinue: unique symbol;
  export type HookContinue = { readonly [hookContinue]: true };
  export type HookHandler<H extends PluginHookName> = (
    event: PluginHooks[H]['event'],
    next: (event?: PluginHooks[H]['event']) => HookContinue
  ) =>
    | HookContinue
    | PluginHooks[H]['result']
    | void
    | Promise<HookContinue | PluginHooks[H]['result'] | void>;

  export type OrcaWorkerApi = {
    readonly api: HostApiVersion;
    readonly commands: {
      register(
        commandId: string,
        handler: (args: unknown, context: CommandContext) => unknown
      ): Disposable;
    };
    readonly events: {
      on<E extends PluginEventName>(
        event: E,
        handler: (payload: PluginEvents[E]) => void | Promise<void>
      ): Disposable;
    };
    readonly hooks: {
      on<H extends PluginHookName>(hook: H, handler: HookHandler<H>): Disposable;
    };
    readonly host: HostApi<'worker'>;
    readonly panels: PanelsApi;
    readonly storage: StorageApi;
    readonly settings: SettingsApi;
    readonly secrets: SecretsApi;
    readonly grantedCapabilities: readonly string[];
    log(message: string): void;
  };

  export type Activate = (orca: OrcaWorkerApi) => void | Promise<void>;
}
