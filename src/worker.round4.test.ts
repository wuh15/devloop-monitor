// Review round 4 suggestions (worker): the grace period is used up by a re-subscribe, and an
// old-format watch without `shown` compares versions only.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildArgs, type OrcaQuery } from './allowlist.ts'
import type { Snapshot } from './model.ts'
import * as main from './worker.ts'

type WatchAnswer = { snapshot: Snapshot | null; again: boolean }
const DEFAULT_LIMITS = { ...main.LIMITS }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function fakeCli(log: string[][]) {
  return async (_exe: string, query: OrcaQuery) => {
    const args = buildArgs(query)
    log.push(args)
    if (args[1] === 'run-list') return { ok: true, result: { runs: [{ id: 'run_a', objective: 'a' }] } }
    if (args[1] === 'task-list') return { ok: true, result: { tasks: [{ id: 't', title: 'coder: a', status: 'dispatched' }] } }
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

test('a re-subscribe uses up the grace period: closing the panel right after stops polling', async () => {
  main.LIMITS.watchHoldMs = 30
  main.setQueryRunnerForTests(fakeCli([]))
  const worker = await mountWorker(main, { host: mockHost() })
  const monitor = main.monitorForTests()!
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  // A watch is answered normally (held, then timed out): grace starts.
  await monitor.watch(null, snap.version, snap.instance, 'run_a', 'devloop-monitor', new AbortController().signal)
  assert.equal(monitor.leaseForTests(), true, 'grace while the panel re-issues its watch')
  // The panel re-subscribes at once, then closes.
  const panel = new AbortController()
  const resub = monitor.watch(null, snap.version, snap.instance, 'run_a', 'devloop-monitor', panel.signal)
  await sleep(5)
  panel.abort()
  assert.deepEqual(await resub, { snapshot: null, again: false })
  assert.equal(monitor.leaseForTests(), false, 'no leftover grace after the closing panel’s watch')
  await finish(worker)
})

test('an old-format watch without `shown` is held, not answered again in a loop', async () => {
  main.LIMITS.watchHoldMs = 60
  main.setQueryRunnerForTests(fakeCli([]))
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  const started = Date.now()
  let immediate = 0
  for (let i = 0; i < 3; i++) {
    const t = Date.now()
    const answer = (await worker.request('devloop.watch', { since: snap.version, instance: snap.instance })) as WatchAnswer
    if (Date.now() - t < 40) immediate++
    assert.equal(answer.snapshot, null, 'nothing new: no snapshot')
  }
  assert.equal(immediate, 0, 'every watch was held')
  assert.ok(Date.now() - started >= 150)
  // Explicit `shown: null` (a panel showing nothing yet) still gets the snapshot at once.
  const fresh = (await worker.request('devloop.watch', { since: snap.version, instance: snap.instance, shown: null })) as WatchAnswer
  assert.equal(fresh.snapshot?.runId, 'run_a')
  await finish(worker)
})
