// `orca plugin check` renders the panel once per scenario. The worker requests are stubbed with
// snapshots built from the fixtures, so check never runs the Orca CLI.
import { defineCheck } from 'orca/testing'
import { completeRaw, reviewRunningRaw, snapshotOf, waitingRaw } from '../test/fixtures.ts'

const idle = () => ({ snapshot: null, again: false })
const scenario = (snapshot: unknown) => ({
  requests: { 'devloop.snapshot': () => snapshot, 'devloop.watch': idle, 'devloop.focus': () => ({ focused: true }) }
})

export default defineCheck({
  complete: scenario(snapshotOf(completeRaw())),
  reviewing: scenario(snapshotOf(reviewRunningRaw())),
  waiting: scenario(snapshotOf(waitingRaw())),
  empty: scenario({ ...snapshotOf(null), runs: [], runId: null, defaultRunId: null }),
  error: scenario({ ...snapshotOf(null), run: null, error: 'run-list failed: spawn ENOENT' })
})
