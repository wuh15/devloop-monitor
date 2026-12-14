// Review round 2 regressions (C1-C6, worker side), with the Orca CLI replaced by fakes.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { assertAllowedArgv, buildArgs, type OrcaQuery } from './allowlist.ts'
import type { Snapshot } from './model.ts'
import * as main from './worker.ts'

type Json = Record<string, any>
type WatchAnswer = { snapshot: Snapshot | null; again: boolean }
const DEFAULT_LIMITS = { ...main.LIMITS }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * A fake CLI over named runs: `runs` in run-list order (newest first), each with the statuses of
 * its tasks (a status may be any JSON, to test odd shapes). Worker-list and inbox are empty.
 */
function fakeCli(state: { runs: { id: string; tasks: unknown[] }[]; delayMs?: number; failWith?: string }, log: string[][]) {
  return async (_exe: string, query: OrcaQuery) => {
    const args = buildArgs(query)
    assertAllowedArgv(args)
    log.push(args)
    if (state.delayMs) await sleep(state.delayMs)
    if (state.failWith) throw new Error(state.failWith)
    if (args[1] === 'run-list') return { ok: true, result: { runs: state.runs.map((r) => ({ id: r.id, objective: `objective ${r.id}` })) } }
    const runId = args.includes('--run') ? args[args.indexOf('--run') + 1] : (args[3] ?? '').replace('run:', '')
    const run = state.runs.find((r) => r.id === runId)
    if (args[1] === 'task-list') {
      return { ok: true, result: { runId, tasks: (run?.tasks ?? []).map((status, i) => ({ id: `task_${runId}_${i}`, title: `coder: ${runId}`, status })) } }
    }
    if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
    if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
    return { ok: true, result: {} }
  }
}

async function finish(worker: { deactivate(): Promise<void> }): Promise<void> {
  await worker.deactivate()
  main.setQueryRunnerForTests()
  Object.assign(main.LIMITS, DEFAULT_LIMITS)
}

const pending = async <T>(p: Promise<T>, ms = 60): Promise<boolean> =>
  Promise.race([p.then(() => false), sleep(ms).then(() => true)])

test('C1: after a worker restart a watch with an old since/instance gets the new worker’s snapshot', async () => {
  const state = { runs: [{ id: 'run_a', tasks: ['dispatched'] }] }
  main.setQueryRunnerForTests(fakeCli(state, []))
  const first = await mountWorker(main, { host: mockHost() })
  let snap = (await first.request('devloop.snapshot', {})) as Snapshot
  for (let i = 0; i < 5; i++) {
    state.runs[0].tasks.push('dispatched') // a change per refresh: versions climb to ~6
    snap = (await first.request('devloop.snapshot', { force: true })) as Snapshot
  }
  const oldInstance = snap.instance
  const oldVersion = snap.version
  assert.ok(oldVersion >= 6)
  await first.deactivate()

  // The worker restarts: versions start over at 1 under a new instance id.
  state.runs[0].tasks = ['completed']
  const second = await mountWorker(main, { host: mockHost() })
  const answer = (await second.request('devloop.watch', { since: oldVersion, instance: oldInstance })) as WatchAnswer
  assert.ok(answer.snapshot, 'the old since does not hold the new worker back')
  assert.notEqual(answer.snapshot!.instance, oldInstance)
  assert.ok(answer.snapshot!.version < oldVersion)
  const forced = (await second.request('devloop.snapshot', { force: true })) as Snapshot
  assert.equal(forced.instance, answer.snapshot!.instance)
  await finish(second)
})

test('C2: the cached snapshot follows the current default run; an answered version is not re-sent', async () => {
  const state = {
    runs: [
      { id: 'run_a', tasks: ['dispatched'] },
      { id: 'run_b', tasks: ['dispatched'] }
    ]
  }
  const log: string[][] = []
  main.setQueryRunnerForTests(fakeCli(state, log))
  const worker = await mountWorker(main, { host: mockHost() })
  const a = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(a.runId, 'run_a')
  await worker.request('devloop.snapshot', { runId: 'run_b' }) // B cached while A was the default
  state.runs[0].tasks = ['completed'] // A finishes
  await worker.request('devloop.snapshot', { runId: 'run_a', force: true })

  const auto = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(auto.runId, 'run_b')
  assert.equal(auto.defaultRunId, 'run_b', 'not the stale default stamped when B was cached')
  const watched = (await worker.request('devloop.watch', { since: 0, instance: auto.instance })) as WatchAnswer
  assert.equal(watched.snapshot?.runId, 'run_b')
  assert.equal(watched.snapshot?.defaultRunId, 'run_b')

  // A panel that saw this version must not get it again at once: the watch holds (lease kept).
  const next = worker.request('devloop.watch', { since: watched.snapshot!.version, instance: auto.instance, shown: watched.snapshot!.runId }) as Promise<WatchAnswer>
  assert.equal(await pending(next), true, 'held, not answered again')
  assert.equal(main.statsForTests()!.watchers, 1, 'the subscription is live')
  await finish(worker)
  assert.deepEqual(await next, { snapshot: null, again: false })
})

test('C3: activity probing continues past the first five runs; a deleted pick follows the default', async () => {
  const runs = [1, 2, 3, 4, 5].map((i) => ({ id: `run_${i}`, tasks: ['completed'] as unknown[] }))
  runs.push({ id: 'run_6', tasks: ['dispatched'] }, { id: 'run_7', tasks: ['completed'] })
  const log: string[][] = []
  main.setQueryRunnerForTests(fakeCli({ runs }, log))
  const worker = await mountWorker(main, { host: mockHost() })
  assert.equal(((await worker.request('devloop.snapshot', {})) as Snapshot).runId, 'run_6')
  assert.equal(((await worker.request('devloop.snapshot', { force: true })) as Snapshot).runId, 'run_6')
  assert.equal(((await worker.request('devloop.snapshot', { force: true })) as Snapshot).runId, 'run_6')
  await finish(worker)

  // The persisted pick was deleted: auto mode, which probes and finds the active run.
  main.setQueryRunnerForTests(
    fakeCli(
      {
        runs: [
          { id: 'run_x', tasks: ['completed'] },
          { id: 'run_y', tasks: ['dispatched'] }
        ]
      },
      []
    )
  )
  const worker2 = await mountWorker(main, { host: mockHost() })
  const snap = (await worker2.request('devloop.snapshot', { runId: 'run_deleted' })) as Snapshot
  assert.equal(snap.runId, 'run_y')
  await finish(worker2)
})

test('C4: forced refreshes are merged, and skipped once every request for them was cancelled', async () => {
  const state = { runs: [{ id: 'run_a', tasks: ['dispatched'] }], delayMs: 60 }
  const log: string[][] = []
  main.setQueryRunnerForTests(fakeCli(state, log))
  const worker = await mountWorker(main, { host: mockHost() })
  const monitor = main.monitorForTests()!
  const runLists = () => log.filter((a) => a[1] === 'run-list').length

  // A plain poll is running; three Refresh presses queue behind it as ONE forced poll.
  const plain = monitor.snapshot(null, false)
  const presses = [new AbortController(), new AbortController(), new AbortController()]
  const forced = presses.map((c) => monitor.snapshot(null, true, c.signal))
  await Promise.all([plain, ...forced])
  assert.equal(runLists(), 2, 'one plain poll + one merged forced poll')

  // The panel closes while the presses wait: the queued forced poll never runs.
  const plain2 = monitor.snapshot('run_a', true) // keeps a poll running (no signal: an internal caller)
  await sleep(5)
  const before = runLists()
  const closing = [new AbortController(), new AbortController(), new AbortController()]
  const queued = closing.map((c) => monitor.snapshot(null, true, c.signal))
  closing.forEach((c) => c.abort())
  await Promise.all([plain2, ...queued])
  await sleep(main.LIMITS.graceMs > 1000 ? 200 : 50)
  assert.equal(runLists(), before, 'no new round for cancelled refreshes')
  await finish(worker)
})

test('C5: huge ids and errors never make a snapshot exceed the post limit', async () => {
  const huge = 'x'.repeat(100_000)
  main.setQueryRunnerForTests(
    fakeCli(
      {
        runs: [
          { id: huge, tasks: ['dispatched'] },
          { id: 'run_ok', tasks: ['dispatched'] }
        ]
      },
      []
    )
  )
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  const bytes = (v: unknown) => main.utf8Bytes(JSON.stringify(v))
  assert.ok(bytes(snap) <= main.LIMITS.maxSnapshotBytes, `${bytes(snap)} bytes`)
  assert.deepEqual(snap.runs.map((r) => r.id), ['run_ok'], 'an id the allowlist refuses is dropped')
  await finish(worker)

  main.setQueryRunnerForTests(fakeCli({ runs: [], failWith: `boom ${'错'.repeat(100_000)}` }, []))
  const worker2 = await mountWorker(main, { host: mockHost() })
  const empty = (await worker2.request('devloop.snapshot', {})) as Snapshot
  assert.ok(bytes(empty) <= main.LIMITS.maxSnapshotBytes, `${bytes(empty)} bytes`)
  assert.ok((empty.error ?? '').length <= main.LIMITS.maxErrorChars)
  await finish(worker2)

  // fitSnapshot's own fallback is re-checked too.
  const body = { runs: [], runId: 'r', defaultRunId: 'r', run: null, error: '错'.repeat(200_000), warnings: ['w'.repeat(300_000)] }
  assert.ok(bytes(main.fitSnapshot(body, main.LIMITS.maxSnapshotBytes)) <= main.LIMITS.maxSnapshotBytes)
})

test('C6: odd task statuses neither break the poll nor count as active', async () => {
  const log: string[][] = []
  main.setQueryRunnerForTests(
    fakeCli(
      {
        runs: [
          { id: 'run_odd', tasks: [{ toString: 'ok' }, null] },
          { id: 'run_real', tasks: ['dispatched'] }
        ]
      },
      log
    )
  )
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(snap.error, null)
  assert.equal(snap.runId, 'run_real', 'unknown statuses are not "active"')
  const odd = (await worker.request('devloop.snapshot', { runId: 'run_odd' })) as Snapshot
  assert.equal(odd.runId, 'run_odd')
  assert.ok(odd.run, 'the odd run still renders')
  assert.deepEqual(worker.refusals, [])
  await finish(worker)
})
