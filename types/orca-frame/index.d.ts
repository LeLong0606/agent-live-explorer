// Minimal fallback Orca frame typings for CI and fresh clones without local `.orca/types/`.

declare module 'orca/frame' {
  import type {
    Disposable,
    HostApi,
    HostApiVersion,
    PluginBridgeApi,
    PluginEvents,
  } from 'orca/host';

  export type FrameTheme = { colorScheme: 'light' | 'dark' };
  export type FrameEvents = PluginEvents & {
    theme: FrameTheme;
  };

  export type OrcaFrameApi = {
    readonly api: HostApiVersion;
    readonly host: HostApi<'panel' | 'editor'>;
    readonly locale: string;
    readonly plugin: PluginBridgeApi;
    on<E extends keyof FrameEvents>(
      event: E,
      handler: (payload: FrameEvents[E]) => unknown
    ): Disposable;
  };

  global {
    var orca: OrcaFrameApi;
  }
}
