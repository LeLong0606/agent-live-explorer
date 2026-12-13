// Minimal fallback Orca typings for CI and fresh clones without local `.orca/types/`.
// Local development with `orca plugin types` automatically overrides this via `tsconfig.json#typeRoots`.

declare module 'orca' {
  export type Disposable = { dispose(): void };
  export type Theme = { colorScheme: 'light' | 'dark' };
  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue };

  export interface PluginRequests {}
  export interface PluginPanelEvents {}
}
