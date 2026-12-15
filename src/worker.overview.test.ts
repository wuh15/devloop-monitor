// The all-runs view asks for `overview`: every active run among the newest is found, not only the
// newest one, and the run list says which runs are active.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildArgs, type OrcaQuery } from './allowlist.ts'
import type { Snapshot } from './model.ts'
import * as main from './worker.ts'

const RUNS = ['run_1', 'run_2', 'run_3', 'run_4', 'run_5', 'run_6', 'run_7']
// Newest first: run_1, run_3 and run_6 are active, the rest finished.
const ACTIVE = new Set(['run_1', 'run_3', 'run_6'])

function runner(taskLists: string[]) {
  return async (_exe: string, q: OrcaQuery) => {
    const args = buildArgs(q)
    if (args[1] === 'run-list') return { ok: true, result: { runs: RUNS.map((id) => ({ id, objective: `objective ${id}` })) } }
    const id = args.includes('--run') ? args[args.indexOf('--run') + 1] : ''
    if (args[1] === 'task-list') {
      taskLists.push(id)
      return { ok: true, result: { tasks: [{ id: `t_${id}`, title: 'coder: x', status: ACTIVE.has(id) ? 'dispatched' : 'completed' }] } }
    }
    if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
    return { ok: true, result: { messages: [] } }
  }
}

const activeOf = (s: Snapshot): string[] => s.runs.filter((r) => r.active === true).map((r) => r.id)

test('without overview the activity walk stops at the newest active run', async () => {
  const taskLists: string[] = []
  main.setQueryRunnerForTests(runner(taskLists))
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(snap.runId, 'run_1')
  // One batch of five is probed (run_3 is found on the way); nothing behind it.
  assert.ok(!activeOf(snap).includes('run_6'))
  assert.ok(!taskLists.includes('run_6'), 'runs behind the first active one are not probed')
  await worker.deactivate()
  main.setQueryRunnerForTests()
})

test('overview: every active run among the newest is probed and marked active', async () => {
  const taskLists: string[] = []
  main.setQueryRunnerForTests(runner(taskLists))
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', { overview: true })) as Snapshot
  assert.equal(snap.runId, 'run_1', 'the default run is still the newest active one')
  assert.deepEqual(activeOf(snap), ['run_1', 'run_3', 'run_6'])
  assert.equal(snap.runs.find((r) => r.id === 'run_2')?.active, false)
  await worker.deactivate()
  main.setQueryRunnerForTests()
})

test('overview after a plain request re-polls instead of answering the narrow cache', async () => {
  const taskLists: string[] = []
  main.setQueryRunnerForTests(runner(taskLists))
  const worker = await mountWorker(main, { host: mockHost() })
  await worker.request('devloop.snapshot', {})
  const snap = (await worker.request('devloop.snapshot', { overview: true })) as Snapshot
  assert.deepEqual(activeOf(snap), ['run_1', 'run_3', 'run_6'])
  // A watch with overview keeps the regular polls probing all of them.
  const m = main.monitorForTests()!
  const c = new AbortController()
  void m.watch(null, snap.version, snap.instance, snap.runId, 'panel-1', c.signal, true)
  taskLists.length = 0
  await new Promise((r) => setTimeout(r, 20))
  await m.pollForTests([null])
  assert.ok(taskLists.length > 0)
  c.abort()
  await worker.deactivate()
  main.setQueryRunnerForTests()
})
