// Two open panels on one worker, watching different runs: each gets only its own run's updates.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildArgs, type OrcaQuery } from './allowlist.ts'
import type { Snapshot } from './model.ts'
import * as main from './worker.ts'

type WatchAnswer = { snapshot: Snapshot | null; again: boolean }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('two panels on different runs: one poll serves both, updates reach only the right panel', async () => {
  const state = { a: ['dispatched'], b: ['dispatched'] }
  const inboxQueries: string[] = []
  main.setQueryRunnerForTests(async (_exe: string, q: OrcaQuery) => {
    const args = buildArgs(q)
    if (args[1] === 'run-list') return { ok: true, result: { runs: [{ id: 'run_a', objective: 'A' }, { id: 'run_b', objective: 'B' }] } }
    const id = args.includes('--run') ? args[args.indexOf('--run') + 1] : (args[3] ?? '').replace('run:', '')
    if (args[1] === 'inbox') inboxQueries.push(id)
    if (args[1] === 'task-list') {
      return { ok: true, result: { tasks: (id === 'run_a' ? state.a : state.b).map((s, i) => ({ id: `t_${id}_${i}`, title: 'coder: x', status: s })) } }
    }
    if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
    return { ok: true, result: { messages: [] } }
  })
  const worker = await mountWorker(main, { host: mockHost() })
  const m = main.monitorForTests()!
  await m.pollForTests(['run_b', null])
  const p1 = (await worker.request('devloop.snapshot', {})) as Snapshot // panel 1: auto mode
  const p2 = (await worker.request('devloop.snapshot', { runId: 'run_b' })) as Snapshot // panel 2: picked run_b
  assert.equal(p1.runId, 'run_a')
  assert.equal(p2.runId, 'run_b')

  const c1 = new AbortController()
  const c2 = new AbortController()
  let r1: WatchAnswer | null = null
  let r2: WatchAnswer | null = null
  void m.watch(null, p1.version, p1.instance, p1.runId, 'panel-1', c1.signal).then((r) => (r1 = r))
  void m.watch('run_b', p2.version, p2.instance, p2.runId, 'panel-2', c2.signal).then((r) => (r2 = r))

  inboxQueries.length = 0
  state.b = ['dispatched', 'dispatched'] // only run_b changes
  await m.pollForTests(['run_b', null])
  await sleep(50)
  assert.deepEqual([...new Set(inboxQueries)].sort(), ['run_a', 'run_b'], 'one round queries both watched runs')
  assert.equal(r1, null, 'panel 1 (run_a) is not woken by run_b')
  assert.equal(r2!.snapshot?.runId, 'run_b', 'panel 2 gets run_b’s update')
  await sleep(main.LIMITS.postMinIntervalMs + 100)
  for (const p of worker.posts) {
    const s = p.payload as Snapshot
    if (p.panel === 'panel-1') assert.equal(s.runId, 'run_a')
    if (p.panel === 'panel-2') assert.equal(s.runId, 'run_b')
    assert.notEqual(p.panel, undefined, 'posts are addressed to a panel, never broadcast')
  }
  c1.abort()
  c2.abort()
  await worker.deactivate()
  main.setQueryRunnerForTests()
})
