// `orca plugin check` renders the panel once per scenario. The worker requests are stubbed with
// snapshots built from the fixtures, so check never runs the Orca CLI.
import { defineCheck } from 'orca/testing'
import type { RawRunData, Snapshot } from './model.ts'
import { completeRaw, reviewRunningRaw, snapshotOf, waitingRaw } from '../test/fixtures.ts'

const idle = () => ({ snapshot: null, again: false })
const scenario = (snapshot: unknown) => ({
  requests: { 'devloop.snapshot': () => snapshot, 'devloop.watch': idle, 'devloop.focus': () => ({ focused: true }) }
})

// Three projects' loops at once (all-runs view): each run answers with its own snapshot.
const PROJECTS: [string, string, () => RawRunData][] = [
  ['run_proj_a', 'Project A: fix handoff failure in the planner', reviewRunningRaw],
  ['run_proj_b', 'Project B: rail transit pull-back after arrival', waitingRaw],
  ['run_proj_c', 'Project C: station check tolerance', completeRaw]
]
const multiRuns = PROJECTS.map(([id, objective]) => ({ id, objective, legacy: false, active: true }))
const multiSnap = (runId: string | null | undefined): Snapshot => {
  const [id, objective, raw] = PROJECTS.find(([p]) => p === runId) ?? PROJECTS[0]
  const base = snapshotOf(raw())
  return { ...base, runId: id, defaultRunId: PROJECTS[0][0], runs: multiRuns, run: { ...base.run!, id, objective } }
}

export default defineCheck({
  multi: {
    requests: {
      'devloop.snapshot': (input: { runId?: string | null }) => multiSnap(input.runId),
      'devloop.watch': idle,
      'devloop.focus': () => ({ focused: true })
    }
  },
  single: { ...scenario(snapshotOf(completeRaw())), persisted: { workspace: { viewMode: 'single' } } },
  complete: scenario(snapshotOf(completeRaw())),
  reviewing: scenario(snapshotOf(reviewRunningRaw())),
  waiting: scenario(snapshotOf(waitingRaw())),
  empty: scenario({ ...snapshotOf(null), runs: [], runId: null, defaultRunId: null }),
  error: scenario({ ...snapshotOf(null), run: null, error: 'run-list failed: spawn ENOENT' })
})
