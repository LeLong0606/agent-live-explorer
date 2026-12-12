import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { CommandWindowEntry } from '../../shared/types.ts';

export const MAX_VISIBLE_WINDOWS = 6;

export type DesktopWindow = {
  id: string;
  kind: 'code' | 'terminal';
  title: string;
  relPath?: string;
  commandId?: string;
  agentId?: string;
  agentRole?: string;
  agentModel?: string;
  agentColor?: string;
  statusText?: string;
  isCompleted?: boolean;
  minimized: boolean;
  zIndex: number;
  x: number;
  y: number;
  updatedAt: number;
  flashUntil?: number;
};

export type DesktopLayout = 'lab' | 'grid' | 'cascade';

export type WindowManagerState = {
  windows: DesktopWindow[];
  layout: DesktopLayout;
  nextZ: number;
  activeAgentFilter: string | null;
};

export type WindowAction =
  | {
      type: 'OPEN_CODE_WINDOW';
      relPath: string;
      agentId?: string;
      agentRole?: string;
      agentModel?: string;
      agentColor?: string;
      now?: number;
    }
  | {
      type: 'UPSERT_TERMINAL_WINDOW';
      command: CommandWindowEntry;
      now?: number;
    }
  | { type: 'BRING_TO_FRONT'; id: string }
  | { type: 'MINIMIZE'; id: string }
  | { type: 'RESTORE'; id: string }
  | { type: 'CLOSE'; id: string }
  | { type: 'MOVE'; id: string; x: number; y: number }
  | { type: 'CLEAR_DONE' }
  | { type: 'SET_LAYOUT'; layout: DesktopLayout }
  | { type: 'SET_AGENT_FILTER'; agentId: string | null };

export const INITIAL_WINDOW_STATE: WindowManagerState = {
  windows: [],
  layout: 'lab',
  nextZ: 10,
  activeAgentFilter: null,
};

function enforceVisibleCap(windows: DesktopWindow[]): DesktopWindow[] {
  const visible = windows.filter((w) => !w.minimized);
  if (visible.length <= MAX_VISIBLE_WINDOWS) return windows;

  const toMinimizeCount = visible.length - MAX_VISIBLE_WINDOWS;
  const sortedCandidates = [...visible].sort((a, b) => {
    const compA = a.isCompleted ? 0 : 1;
    const compB = b.isCompleted ? 0 : 1;
    if (compA !== compB) return compA - compB;
    return a.updatedAt - b.updatedAt;
  });

  const minimizeIds = new Set(sortedCandidates.slice(0, toMinimizeCount).map((w) => w.id));
  return windows.map((w) => (minimizeIds.has(w.id) ? { ...w, minimized: true } : w));
}

export function windowManagerReducer(
  state: WindowManagerState,
  action: WindowAction
): WindowManagerState {
  switch (action.type) {
    case 'OPEN_CODE_WINDOW': {
      const id = `code:${action.relPath}`;
      const now = action.now ?? Date.now();
      const idx = state.windows.findIndex((w) => w.id === id);
      const nextZ = state.nextZ + 1;
      const baseName = action.relPath.split('/').pop() ?? action.relPath;

      let nextWindows: DesktopWindow[];
      if (idx !== -1) {
        nextWindows = state.windows.map((w, i) =>
          i === idx
            ? {
                ...w,
                minimized: false,
                zIndex: nextZ,
                updatedAt: now,
                flashUntil: now + 1200,
                agentId: action.agentId ?? w.agentId,
                agentRole: action.agentRole ?? w.agentRole,
                agentModel: action.agentModel ?? w.agentModel,
                agentColor: action.agentColor ?? w.agentColor,
              }
            : w
        );
      } else {
        const offset = (state.windows.length % 5) * 26;
        nextWindows = [
          ...state.windows,
          {
            id,
            kind: 'code',
            title: baseName,
            relPath: action.relPath,
            agentId: action.agentId,
            agentRole: action.agentRole,
            agentModel: action.agentModel,
            agentColor: action.agentColor,
            isCompleted: false,
            minimized: false,
            zIndex: nextZ,
            x: 16 + offset,
            y: 16 + offset,
            updatedAt: now,
            flashUntil: now + 1200,
          },
        ];
      }

      return {
        ...state,
        nextZ,
        windows: enforceVisibleCap(nextWindows),
      };
    }

    case 'UPSERT_TERMINAL_WINDOW': {
      const cmd = action.command;
      const id = `term:${cmd.id}`;
      const now = action.now ?? Date.now();
      const idx = state.windows.findIndex((w) => w.id === id);
      const isCompleted = cmd.status !== 'running';

      if (idx !== -1) {
        const nextWindows = state.windows.map((w, i) =>
          i === idx
            ? {
                ...w,
                title: cmd.toolSummary || 'PowerShell',
                isCompleted,
                updatedAt: now,
              }
            : w
        );
        return { ...state, windows: nextWindows };
      }

      const nextZ = state.nextZ + 1;
      const offset = (state.windows.length % 5) * 26;
      const nextWindows = [
        ...state.windows,
        {
          id,
          kind: 'terminal' as const,
          title: cmd.toolSummary || 'PowerShell',
          commandId: cmd.id,
          agentId: cmd.agentId,
          agentRole: cmd.agentRole,
          agentColor: cmd.agentColor,
          isCompleted,
          minimized: false,
          zIndex: nextZ,
          x: 24 + offset,
          y: 24 + offset,
          updatedAt: now,
          flashUntil: now + 1000,
        },
      ];

      return {
        ...state,
        nextZ,
        windows: enforceVisibleCap(nextWindows),
      };
    }

    case 'BRING_TO_FRONT': {
      const nextZ = state.nextZ + 1;
      return {
        ...state,
        nextZ,
        windows: state.windows.map((w) => (w.id === action.id ? { ...w, zIndex: nextZ } : w)),
      };
    }

    case 'MINIMIZE':
      return {
        ...state,
        windows: state.windows.map((w) => (w.id === action.id ? { ...w, minimized: true } : w)),
      };

    case 'RESTORE': {
      const nextZ = state.nextZ + 1;
      const restored = state.windows.map((w) =>
        w.id === action.id ? { ...w, minimized: false, zIndex: nextZ, updatedAt: Date.now() } : w
      );
      return {
        ...state,
        nextZ,
        windows: enforceVisibleCap(restored),
      };
    }

    case 'CLOSE':
      return {
        ...state,
        windows: state.windows.filter((w) => w.id !== action.id),
      };

    case 'MOVE':
      return {
        ...state,
        windows: state.windows.map((w) =>
          w.id === action.id ? { ...w, x: Math.max(0, action.x), y: Math.max(0, action.y) } : w
        ),
      };

    case 'CLEAR_DONE':
      return {
        ...state,
        windows: state.windows.filter((w) => w.kind === 'code' || !w.isCompleted),
      };

    case 'SET_LAYOUT':
      return { ...state, layout: action.layout };

    case 'SET_AGENT_FILTER':
      return { ...state, activeAgentFilter: action.agentId };

    default:
      return state;
  }
}

export function useWindowManager(commands: CommandWindowEntry[]) {
  const [state, dispatch] = useReducer(windowManagerReducer, INITIAL_WINDOW_STATE);
  const autoMinTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const seenFinished = useRef<Set<string>>(new Set());

  // Sync incoming commands to terminal windows & schedule 10s auto-minimize after completion
  useEffect(() => {
    for (const cmd of commands) {
      dispatch({ type: 'UPSERT_TERMINAL_WINDOW', command: cmd });
      const winId = `term:${cmd.id}`;
      if (cmd.status !== 'running' && !seenFinished.current.has(winId)) {
        seenFinished.current.add(winId);
        const timer = setTimeout(() => {
          autoMinTimers.current.delete(winId);
          dispatch({ type: 'MINIMIZE', id: winId });
        }, 10000);
        autoMinTimers.current.set(winId, timer);
      }
    }
  }, [commands]);

  useEffect(() => {
    return () => {
      for (const t of autoMinTimers.current.values()) clearTimeout(t);
      autoMinTimers.current.clear();
    };
  }, []);

  const cancelAutoMinimize = useCallback((id: string) => {
    const t = autoMinTimers.current.get(id);
    if (t) {
      clearTimeout(t);
      autoMinTimers.current.delete(id);
    }
  }, []);

  return {
    state,
    dispatch,
    cancelAutoMinimize,
  };
}
