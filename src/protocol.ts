// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Snapshot } from './model.ts'

export type { Snapshot } from './model.ts'

/** How long the worker holds a `devloop.watch` before answering when nothing changed. */
export const WATCH_HOLD_MS = 25_000

declare module 'orca' {
  interface PluginRequests {
    /**
     * The snapshot for `runId` (or the newest active run): from the cache, or re-queried from the
     * CLI when there is none or `force` is set (Refresh).
     */
    /** `overview`: the panel shows every active run, so the activity of the newest runs is probed. */
    'devloop.snapshot': { input: { runId?: string | null; force?: boolean; overview?: boolean }; output: Snapshot }
    /**
     * Long poll that doubles as the panel's lease: while one is pending the worker keeps polling.
     * Answers with the newer snapshot as soon as its version passes `since`, or `{ snapshot: null }`
     * after about 25 s. `again: false` means the worker is stopping (or the watch was cancelled);
     * the panel re-issues it after a short pause, which starts the worker again.
     */
    'devloop.watch': {
      /** `since` counts only for the worker `instance` that issued it (a restart resets versions). */
      /** `shown`: the run the panel shows now; a snapshot of another run is always answered. */
      /** `overview`: as for `devloop.snapshot`; `runs[].active` then covers the newest runs. */
      input: { runId?: string | null; since: number; instance?: string | null; shown?: string | null; overview?: boolean }
      output: { snapshot: Snapshot | null; again: boolean }
    }
    /** Focuses a worker's terminal (terminal.focus); `focused: false` when it no longer exists. */
    'devloop.focus': { input: { terminalId: string }; output: { focused: boolean; error?: string } }
  }
  interface PluginPanelEvents {
    /** Posted (coalesced, rate-limited) to the panels watching a run when its snapshot changes. */
    'devloop.changed': Snapshot
  }
}
