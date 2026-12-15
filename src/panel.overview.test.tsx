// The all-runs view: several projects' dev-loops shown at once, one card per active run.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import type { RawRunData, RunSummary, Snapshot } from './model.ts'
import { completeRaw, reviewRunningRaw, snapshotOf, waitingRaw } from '../test/fixtures.ts'

panel.RETRY.baseMs = 10
panel.RETRY.maxMs = 40
panel.RETRY.idleMs = 10

type Json = Record<string, unknown>
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

async function until(cond: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    await view?.rerender()
    if (cond()) return
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

const OBJECTIVE: Record<string, string> = { run_a: 'Project A: fix handoff', run_b: 'Project B: rail pull-back', run_c: 'Project C: station tolerance' }

function runsOf(active: Record<string, boolean | undefined>): RunSummary[] {
  return ['run_a', 'run_b', 'run_c', 'run_old'].map((id) => {
    const r: RunSummary = { id, objective: OBJECTIVE[id] ?? 'old run', legacy: false }
    if (active[id] !== undefined) r.active = active[id]
    return r
  })
}

/** A snapshot of `id` built from a fixture run, as the worker would answer it. */
function snapOf(id: string, raw: () => RawRunData, version: number, active: Record<string, boolean | undefined>, def = 'run_a'): Snapshot {
  const base = snapshotOf(raw(), version)
  return { ...base, runId: id, defaultRunId: def, runs: runsOf(active), run: { ...base.run!, id, objective: OBJECTIVE[id] ?? id } }
}

const ALL_ACTIVE = { run_a: true, run_b: true, run_c: true, run_old: false }

function host(state: { snaps: Record<string, Snapshot>; watches: Json[]; loads: Json[] }) {
  return mockHost({
    requests: {
      'devloop.snapshot': (input) => {
        state.loads.push(input as Json)
        const runId = (input as { runId?: string | null }).runId ?? 'run_a'
        return state.snaps[runId] ?? state.snaps.run_a
      },
      'devloop.watch': (input) => {
        state.watches.push(input as Json)
        return { snapshot: null, again: false }
      }
    }
  })
}

test('all-runs view is the default: one card per active run, each watched on its own', async () => {
  const state = {
    snaps: {
      run_a: snapOf('run_a', reviewRunningRaw, 1, ALL_ACTIVE),
      run_b: snapOf('run_b', waitingRaw, 2, ALL_ACTIVE),
      run_c: snapOf('run_c', reviewRunningRaw, 3, ALL_ACTIVE)
    },
    watches: [] as Json[],
    loads: [] as Json[]
  }
  view = await mount(panel, { host: host(state) })
  await until(() => !!view!.find({ text: OBJECTIVE.run_c }))
  for (const id of ['run_a', 'run_b', 'run_c']) assert.ok(view.find({ text: OBJECTIVE[id] }), `card of ${id}`)
  assert.equal(view.find({ text: 'old run' }), null, 'finished runs that were never shown are not listed')
  assert.ok(view.find({ text: '3 active runs' }))
  assert.ok(view.find({ text: '1 worker waiting for a person' }), 'run_b status')
  assert.equal(view.find({ label: 'Run' }), null, 'no run picker in this view')
  // The roster watch (default run) asks for the overview; the other two runs have their own watch.
  await until(() => ['run_b', 'run_c'].every((id) => state.watches.some((w) => w.runId === id)))
  assert.ok(state.watches.some((w) => w.runId === null && w.overview === true), 'roster watch')
  assert.equal(state.watches.filter((w) => w.runId === 'run_a').length, 0, 'the default run is covered by the roster watch')
  assert.ok(state.loads.every((l) => l.overview === true))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('a post updates only its own run; an older one is ignored', async () => {
  const state = {
    snaps: {
      run_a: snapOf('run_a', reviewRunningRaw, 1, ALL_ACTIVE),
      run_b: snapOf('run_b', reviewRunningRaw, 2, ALL_ACTIVE),
      run_c: snapOf('run_c', reviewRunningRaw, 3, ALL_ACTIVE)
    },
    watches: [] as Json[],
    loads: [] as Json[]
  }
  view = await mount(panel, { host: host(state) })
  await until(() => !!view!.find({ text: OBJECTIVE.run_c }))
  await view.post('devloop.changed', snapOf('run_b', waitingRaw, 10, ALL_ACTIVE))
  assert.equal(view.findAll({ text: '1 worker waiting for a person' }).length, 1, 'only run_b changed')
  await view.post('devloop.changed', snapOf('run_b', completeRaw, 4, ALL_ACTIVE))
  assert.equal(view.findAll({ text: '1 worker waiting for a person' }).length, 1, 'older snapshot ignored')
})

test('a run that finishes stays shown as finished and is no longer watched; a new run appears', async () => {
  const state = {
    snaps: {
      run_a: snapOf('run_a', reviewRunningRaw, 1, { run_a: true, run_b: true, run_c: false }),
      run_b: snapOf('run_b', reviewRunningRaw, 2, { run_a: true, run_b: true, run_c: false })
    } as Record<string, Snapshot>,
    watches: [] as Json[],
    loads: [] as Json[]
  }
  view = await mount(panel, { host: host(state) })
  await until(() => !!view!.find({ text: OBJECTIVE.run_b }))
  assert.equal(view.find({ text: OBJECTIVE.run_c }), null)

  // run_b finishes, run_c starts: the roster (default run) says so.
  const next = { run_a: true, run_b: false, run_c: true }
  state.snaps.run_c = snapOf('run_c', reviewRunningRaw, 5, next)
  await view.post('devloop.changed', snapOf('run_b', completeRaw, 6, next))
  await view.post('devloop.changed', snapOf('run_a', reviewRunningRaw, 7, next))
  await until(() => !!view!.find({ text: OBJECTIVE.run_c }))
  assert.ok(view.find({ text: OBJECTIVE.run_b }), 'finished run stays visible')
  assert.ok(view.find({ text: /finished/ }))
  assert.ok(view.find({ text: 'PASS after 2 review rounds' }))
  await sleep(50)
  const count = state.watches.filter((w) => w.runId === 'run_b').length
  await sleep(80)
  assert.equal(state.watches.filter((w) => w.runId === 'run_b').length, count, 'run_b is no longer watched')
  assert.ok(state.watches.some((w) => w.runId === 'run_c'), 'run_c is watched')
})

test('no active run: the newest run is shown, expanded', async () => {
  const none = { run_a: false, run_b: false, run_c: false, run_old: false }
  const state = { snaps: { run_a: snapOf('run_a', completeRaw, 1, none) }, watches: [] as Json[], loads: [] as Json[] }
  view = await mount(panel, { host: host(state) })
  await until(() => !!view!.find({ text: OBJECTIVE.run_a }))
  assert.ok(view.find({ text: 'No active run; showing the newest.' }))
  assert.ok(view.find({ text: 'Review r2' }), 'a single card is open')
})

test('switching to the one-run view shows the run picker and is remembered per workspace', async () => {
  const state = {
    snaps: { run_a: snapOf('run_a', reviewRunningRaw, 1, ALL_ACTIVE), run_b: snapOf('run_b', waitingRaw, 2, ALL_ACTIVE), run_c: snapOf('run_c', reviewRunningRaw, 3, ALL_ACTIVE) },
    watches: [] as Json[],
    loads: [] as Json[]
  }
  view = await mount(panel, { host: host(state) })
  await until(() => !!view!.find({ text: OBJECTIVE.run_c }))
  await view.select({ label: 'View' }, 'single')
  assert.equal(view.persisted.workspace.viewMode, 'single')
  await until(() => !!view!.find({ label: 'Run' }))
  assert.equal(view.find({ text: OBJECTIVE.run_b }), null, 'only the picked run is drawn')
  const last = state.loads[state.loads.length - 1]
  assert.equal(last.overview, undefined, 'one-run requests do not ask for the overview')
  await view.select({ label: 'View' }, 'all')
  await until(() => !!view!.find({ text: OBJECTIVE.run_b }))
})
