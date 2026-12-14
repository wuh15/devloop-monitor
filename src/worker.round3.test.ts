// Review round 3 regressions (D1-D3 and the probe suggestion), with the Orca CLI replaced by fakes.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { assertAllowedArgv, buildArgs, type OrcaQuery } from './allowlist.ts'
import type { Snapshot } from './model.ts'
import * as main from './worker.ts'

type WatchAnswer = { snapshot: Snapshot | null; again: boolean }
type Run = { id: string; tasks: unknown[] }
const DEFAULT_LIMITS = { ...main.LIMITS }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A fake CLI over `state.runs` (newest first); each query is logged with its start time. */
function fakeCli(state: { runs: Run[]; delayMs?: number }, log: { args: string[]; at: number }[]) {
  return async (_exe: string, query: OrcaQuery) => {
    const args = buildArgs(query)
    assertAllowedArgv(args)
    log.push({ args, at: Date.now() })
    if (state.delayMs) await sleep(state.delayMs)
    if (args[1] === 'run-list') return { ok: true, result: { runs: state.runs.map((r) => ({ id: r.id, objective: r.id })) } }
    const runId = args.includes('--run') ? args[args.indexOf('--run') + 1] : (args[3] ?? '').replace('run:', '')
    const run = state.runs.find((r) => r.id === runId)
    if (args[1] === 'task-list') {
      return { ok: true, result: { runId, tasks: (run?.tasks ?? []).map((status, i) => ({ id: `task_${runId}_${i}`, title: 'coder: x', status })) } }
    }
    if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
    if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
    return { ok: true, result: {} }
  }
}

const taskLists = (log: { args: string[] }[], runId: string) => log.filter((e) => e.args[1] === 'task-list' && e.args.includes(runId)).length

async function finish(worker: { deactivate(): Promise<void> }): Promise<void> {
  await worker.deactivate()
  main.setQueryRunnerForTests()
  Object.assign(main.LIMITS, DEFAULT_LIMITS)
}

test('D1: a newer run that becomes active is found by regular polls while an older active run is cached', async () => {
  const state = { runs: [{ id: 'run_b', tasks: ['dispatched'] }] as Run[] }
  const log: { args: string[]; at: number }[] = []
  main.setQueryRunnerForTests(fakeCli(state, log))
  const worker = await mountWorker(main, { host: mockHost() })
  const monitor = main.monitorForTests()!
  assert.equal(((await worker.request('devloop.snapshot', {})) as Snapshot).runId, 'run_b')

  // A new run appears at the head of the list with a dispatched task.
  state.runs.unshift({ id: 'run_a', tasks: ['dispatched'] })
  for (let i = 0; i < 3; i++) await monitor.pollForTests() // regular 3-second polls, not Refresh
  assert.ok(taskLists(log, 'run_a') >= 1, 'run_a was probed')
  const auto = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(auto.runId, 'run_a')
  assert.equal(auto.defaultRunId, 'run_a')
  // Runs behind the active one are not probed for activity again and again.
  const before = taskLists(log, 'run_b')
  for (let i = 0; i < 3; i++) await monitor.pollForTests()
  assert.equal(taskLists(log, 'run_b'), before, 'run_b (behind the active run_a) is left alone')
  await finish(worker)
})

test('D2: when the default switches back to a run with an unchanged cache, watchers are told', async () => {
  main.LIMITS.activityTtlMs = 0 // re-probe every poll, so the test needs no 15 s wait
  const state = {
    runs: [
      { id: 'run_a', tasks: ['completed'] },
      { id: 'run_b', tasks: ['dispatched'] }
    ] as Run[]
  }
  main.setQueryRunnerForTests(fakeCli(state, []))
  const worker = await mountWorker(main, { host: mockHost() })
  const monitor = main.monitorForTests()!
  const b1 = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(b1.runId, 'run_b')

  state.runs[0].tasks = ['completed', 'dispatched'] // A gets a task
  const a2 = (await worker.request('devloop.snapshot', { force: true })) as Snapshot
  assert.equal(a2.runId, 'run_a')
  assert.ok(a2.version > b1.version)

  // A panel showing A (since = A's version) holds a watch; then A finishes.
  const held = worker.request('devloop.watch', { since: a2.version, instance: a2.instance, shown: 'run_a' }) as Promise<WatchAnswer>
  await sleep(20)
  state.runs[0].tasks = ['completed', 'completed']
  await monitor.pollForTests()
  const answer = await Promise.race([held, sleep(500).then(() => null)])
  assert.ok(answer, 'the held watch was answered after the default switched')
  assert.equal(answer!.snapshot?.runId, 'run_b')
  assert.equal(answer!.snapshot?.defaultRunId, 'run_b')
  assert.ok(answer!.snapshot!.version < a2.version, 'B’s older (unchanged) snapshot is delivered despite since')

  // A fresh watch from a panel still showing A is answered at once too.
  const again = (await worker.request('devloop.watch', { since: a2.version, instance: a2.instance, shown: 'run_a' })) as WatchAnswer
  assert.equal(again.snapshot?.runId, 'run_b')
  await finish(worker)
})

test('D3: closing the last panel stops the activity probing and detail queries between batches', async () => {
  const runs: Run[] = Array.from({ length: 36 }, (_, i) => ({ id: `run_${i}`, tasks: ['completed'] }))
  const log: { args: string[]; at: number }[] = []
  main.setQueryRunnerForTests(fakeCli({ runs, delayMs: 80 }, log))
  const worker = await mountWorker(main, { host: mockHost() })
  const monitor = main.monitorForTests()!
  const panel = new AbortController()
  const watch = monitor.watch(null, 0, null, null, 'devloop-monitor', panel.signal)
  void monitor.snapshot(null, false, panel.signal) // the panel's first load, also cancelled
  await sleep(120) // run-list done, first probe batch in flight
  const closedAt = Date.now()
  panel.abort()
  assert.deepEqual(await watch, { snapshot: null, again: false })
  await sleep(1_000)
  const after = log.filter((e) => e.at > closedAt)
  assert.deepEqual(after.map((e) => e.args[1]), [], 'no CLI query started after the panel closed')
  assert.equal(main.statsForTests()!.watchers, 0)
  await finish(worker)
})

test('D3: a watch answered normally still keeps the poll alive for the grace period', async () => {
  main.LIMITS.watchHoldMs = 30
  const log: { args: string[]; at: number }[] = []
  main.setQueryRunnerForTests(fakeCli({ runs: [{ id: 'run_a', tasks: ['dispatched'] }] }, log))
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  await worker.request('devloop.watch', { since: snap.version, instance: snap.instance, shown: 'run_a' }) // times out
  assert.equal(main.monitorForTests()!.leaseForTests(), true, 'the panel is about to re-issue its watch: polls continue')
  await finish(worker)
})

test('suggestion: a run whose status became unreadable no longer counts as active', async () => {
  const state = {
    runs: [
      { id: 'run_a', tasks: ['dispatched'] },
      { id: 'run_b', tasks: ['dispatched'] }
    ] as Run[]
  }
  main.setQueryRunnerForTests(fakeCli(state, []))
  const worker = await mountWorker(main, { host: mockHost() })
  assert.equal(((await worker.request('devloop.snapshot', {})) as Snapshot).runId, 'run_a')
  state.runs[0].tasks = [null] // status missing now
  const after = (await worker.request('devloop.snapshot', { force: true })) as Snapshot
  assert.equal(after.runId, 'run_b')
  await finish(worker)
})
