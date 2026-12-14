// Runs src/worker.ts's activate(orca) over a mock host, with the Orca CLI replaced by fixtures.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { assertAllowedArgv, buildArgs, type OrcaQuery } from './allowlist.ts'
import type { Snapshot } from './model.ts'
import * as main from './worker.ts'
import { answerFor, FIX1, REVIEW2, reviewRunningRaw, RUN_ID } from '../test/fixtures.ts'

type Json = Record<string, any>
const R2_TERMINAL = 'term_60c3ddbd-f835-422b-9eb4-bb310be7ccb9'
const DEFAULT_LIMITS = { ...main.LIMITS }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function fixtureRunner(log: string[][], override?: (args: string[]) => unknown) {
  return async (_exe: string, query: OrcaQuery) => {
    const args = buildArgs(query)
    assertAllowedArgv(args)
    log.push(args)
    const answer = override?.(args)
    return answer instanceof Error ? Promise.reject(answer) : (answer ?? answerFor(args))
  }
}

/** Answers from the review-r2-running variant (live worker, terminal retained). */
function runningOverride(raw: Json = reviewRunningRaw() as unknown as Json) {
  return (args: string[]) => {
    if (args[1] === 'worker-list') return raw.workerList
    if (args[1] === 'task-list') return raw.taskList
    if (args[1] === 'inbox') return raw.inbox
    if (args[1] === 'worker-show') return raw.workerShows[args[3]]
    return undefined
  }
}

async function finish(worker: { deactivate(): Promise<void> }): Promise<void> {
  await worker.deactivate()
  main.setQueryRunnerForTests()
  Object.assign(main.LIMITS, DEFAULT_LIMITS)
}

test('answers a snapshot of the newest run from allowlisted queries only', async () => {
  const log: string[][] = []
  main.setQueryRunnerForTests(fixtureRunner(log))
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(snap.runId, RUN_ID)
  assert.equal(snap.defaultRunId, RUN_ID)
  assert.deepEqual(snap.runs.map((r) => r.id), [RUN_ID], 'legacy run hidden')
  assert.equal(snap.run?.statusText, 'PASS after 2 review rounds')
  assert.equal(snap.error, null)
  assert.deepEqual([...new Set(log.map((a) => a[1]))].sort(), ['inbox', 'run-list', 'task-list', 'worker-list', 'worker-show'])
  // A second snapshot comes from the cache: no new CLI calls.
  const calls = log.length
  await worker.request('devloop.snapshot', { runId: RUN_ID })
  assert.equal(log.length, calls)
  // A pending watch resolves at once when the panel is behind, and ends on deactivate otherwise.
  const ahead = (await worker.request('devloop.watch', { since: 0 })) as { snapshot: Snapshot | null; again: boolean }
  assert.equal(ahead.snapshot?.version, snap.version)
  const held = worker.request('devloop.watch', { since: snap.version, instance: snap.instance, shown: snap.runId }) as Promise<{ snapshot: Snapshot | null; again: boolean }>
  await worker.deactivate()
  assert.deepEqual(await held, { snapshot: null, again: false })
  assert.deepEqual(worker.refusals, [])
  await finish(worker)
})

test('rejects bad run ids instead of passing them to the CLI', async () => {
  const log: string[][] = []
  main.setQueryRunnerForTests(fixtureRunner(log))
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', { runId: 'run;rm -rf /' })) as Snapshot
  assert.equal(snap.runId, RUN_ID, 'falls back to the default run')
  assert.ok(log.every((a) => !a.join(' ').includes(';')))
  await finish(worker)
})

test('a CLI failure becomes an error in the snapshot, not a thrown request', async () => {
  main.setQueryRunnerForTests(async () => {
    throw new Error('orca not found')
  })
  const worker = await mountWorker(main, { host: mockHost() })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(snap.run, null)
  assert.match(snap.error ?? '', /orca not found/)
  await finish(worker)
})

test('focus: terminal.focus for a valid id, refused ids never reach the host', async () => {
  main.setQueryRunnerForTests(fixtureRunner([]))
  const host = mockHost({ results: { 'terminal.focus': { focused: true } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('devloop.focus', { terminalId: 'term_3a5a5074-8df8-4c4d-8e0c-817e66c047b0' }), { focused: true })
  assert.deepEqual(await worker.request('devloop.focus', { terminalId: 'term x; rm' }), { focused: false, error: 'invalid terminal id' })
  assert.equal(host.callsOf('terminal.focus').length, 1)
  assert.deepEqual(worker.refusals, [])
  await finish(worker)
})

// ---------------------------------------------------------------- review r1 BLOCKING regressions

test('B3: Refresh (force) re-queries the CLI instead of answering from the cache', async () => {
  const log: string[][] = []
  main.setQueryRunnerForTests(fixtureRunner(log))
  const worker = await mountWorker(main, { host: mockHost() })
  await worker.request('devloop.snapshot', {})
  const before = log.length
  await worker.request('devloop.snapshot', {})
  assert.equal(log.length, before, 'plain snapshot: cache')
  await worker.request('devloop.snapshot', { force: true })
  assert.ok(log.filter((a) => a[1] === 'inbox').length >= 2, 'forced snapshot ran the queries again')
  assert.ok(log.length > before)
  await finish(worker)
})

test('B4: default run is the newest ACTIVE run; posts go only to panels watching that run', async () => {
  const runList = {
    ok: true,
    result: {
      runs: [
        { id: 'run_newdone', objective: 'newer, finished' },
        { id: RUN_ID, objective: 'older, still active' },
        { id: 'run_legacy_local', objective: 'legacy', legacy: true }
      ]
    }
  }
  const active = reviewRunningRaw() as unknown as Json
  const done = { ok: true, result: { runId: 'run_newdone', tasks: [{ id: 'task_x', status: 'completed', title: 'coder: x' }] } }
  const log: string[][] = []
  main.setQueryRunnerForTests(
    fixtureRunner(log, (args) => {
      if (args[1] === 'run-list') return runList
      const runId = args.includes('--run') ? args[args.indexOf('--run') + 1] : args[3]?.replace('run:', '')
      if (runId === 'run_newdone') {
        if (args[1] === 'task-list') return done
        if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
        if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      }
      return runningOverride(active)(args)
    })
  )
  const worker = await mountWorker(main, { host: mockHost({ results: { 'agents.list': { agents: [] } } }) })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(snap.runId, RUN_ID, 'the older run with unfinished tasks wins over the newer finished one')
  assert.equal(snap.defaultRunId, RUN_ID)
  const picked = (await worker.request('devloop.snapshot', { runId: 'run_newdone' })) as Snapshot
  assert.equal(picked.runId, 'run_newdone')

  // Panel A watches the picked finished run, panel B follows the default run.
  const watchA = worker.request('devloop.watch', { runId: 'run_newdone', since: 1e9, instance: main.monitorForTests()!.instance, shown: 'run_newdone' }, { panel: 'devloop-monitor' })
  void watchA
  const postsBefore = worker.posts.length
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', terminalId: R2_TERMINAL, state: 'blocked', receivedAt: Date.now() })
  await sleep(main.LIMITS.postMinIntervalMs + 150)
  const posted = worker.posts.slice(postsBefore).map((p) => (p.payload as Snapshot).runId)
  assert.ok(!posted.includes(RUN_ID), 'no panel watches the default run, so its change is not broadcast')
  await finish(worker)
})

test('B5: long-lived maps stay bounded', async () => {
  const runs = Array.from({ length: 30 }, (_, i) => ({ id: `run_${i}`, objective: `run ${i}` }))
  main.setQueryRunnerForTests(
    fixtureRunner([], (args) => {
      if (args[1] === 'run-list') return { ok: true, result: { runs } }
      if (args[1] === 'task-list') return { ok: true, result: { tasks: [] } }
      if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
      if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      return undefined
    })
  )
  const worker = await mountWorker(main, { host: mockHost() })
  for (const r of runs) await worker.request('devloop.snapshot', { runId: r.id })
  for (let i = 0; i < 300; i++) {
    await worker.emit('agent.status.changed', { workspaceId: null, paneKey: `p${i}`, terminalId: `term_unrelated_${i}`, state: 'working', receivedAt: i + 1 })
  }
  const stats = main.statsForTests()!
  assert.ok(stats.caches <= main.LIMITS.maxRunCaches + 4, `caches ${stats.caches}`)
  assert.equal(stats.agents, 0, 'agents of terminals no run shows are not kept')
  await finish(worker)
})

test('B6: a poll round waits for all its queries; no CLI query after the lease expired', async () => {
  let inFlight = 0
  const log: string[][] = []
  main.setQueryRunnerForTests(async (_exe, query) => {
    const args = buildArgs(query)
    log.push(args)
    inFlight++
    try {
      if (args[1] === 'task-list' && args.includes(RUN_ID)) throw new Error('task-list failed')
      if (args[1] === 'worker-list' || args[1] === 'inbox') await sleep(80)
      return runningOverride()(args) ?? answerFor(args)
    } finally {
      inFlight--
    }
  })
  const worker = await mountWorker(main, { host: mockHost({ settings: { pollSeconds: 60 } }) })
  const snap = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.match(snap.error ?? '', /task-list failed/)
  assert.equal(inFlight, 0, 'the round ended only after the delayed worker-list and inbox')
  await finish(worker)

  // A lease that ended: an agent event later must not start CLI queries.
  Object.assign(main.LIMITS, { watchHoldMs: 30, graceMs: 30 })
  const log2: string[][] = []
  main.setQueryRunnerForTests(fixtureRunner(log2, runningOverride()))
  const worker2 = await mountWorker(main, { host: mockHost({ settings: { pollSeconds: 60 }, results: { 'agents.list': { agents: [] } } }) })
  await worker2.request('devloop.snapshot', {})
  await worker2.request('devloop.watch', { since: 1e9, instance: main.monitorForTests()!.instance, shown: RUN_ID }) // held 30 ms, then ends
  await sleep(120) // past the grace period; the next tick is 60 s away
  const calls = log2.length
  await worker2.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', terminalId: R2_TERMINAL, state: 'blocked', receivedAt: Date.now() })
  await sleep(450)
  assert.equal(log2.length, calls, 'no kick without a lease')
  await finish(worker2)
})

test('B7: bursts of agent events are coalesced into few posts; snapshots fit the post size limit', async () => {
  main.setQueryRunnerForTests(fixtureRunner([], runningOverride()))
  const worker = await mountWorker(main, { host: mockHost({ results: { 'agents.list': { agents: [] } } }) })
  await worker.request('devloop.snapshot', {})
  void worker.request('devloop.watch', { since: 1e9, instance: main.monitorForTests()!.instance, shown: RUN_ID }, { panel: 'devloop-monitor' })
  const before = worker.posts.length
  for (let i = 0; i < 220; i++) {
    await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', terminalId: R2_TERMINAL, state: i % 2 ? 'blocked' : 'working', receivedAt: 1000 + i })
  }
  await sleep(main.LIMITS.postMinIntervalMs * 2 + 100)
  const posts = worker.posts.slice(before)
  assert.ok(posts.length >= 1 && posts.length <= 3, `posts ${posts.length}`)
  const last = posts[posts.length - 1].payload as Snapshot
  assert.equal(last.run?.nodes.find((n) => n.dispatchId === REVIEW2)?.state, 'waiting', 'the last post carries the latest state')
  await finish(worker)

  // 520 runs with 170-character Chinese objectives.
  const runs = Array.from({ length: 520 }, (_, i) => ({ id: `run_${i}`, objective: '测'.repeat(170) }))
  main.setQueryRunnerForTests(fixtureRunner([], (args) => (args[1] === 'run-list' ? { ok: true, result: { runs } } : undefined)))
  const worker2 = await mountWorker(main, { host: mockHost() })
  const big = (await worker2.request('devloop.snapshot', {})) as Snapshot
  const bytes = new TextEncoder().encode(JSON.stringify(big)).length
  assert.ok(bytes <= main.LIMITS.maxSnapshotBytes, `snapshot ${bytes} bytes`)
  assert.ok(big.runs.length <= main.LIMITS.maxRunsInSnapshot + 1)
  await finish(worker2)
})

test('B7: fitSnapshot trims an oversized run below the byte limit', () => {
  const huge = '阻'.repeat(400)
  const body = {
    runs: Array.from({ length: 300 }, (_, i) => ({ id: `r${i}`, objective: huge, legacy: false })),
    runId: 'r0',
    defaultRunId: 'r0',
    run: {
      id: 'r0',
      objective: huge,
      status: 'running' as const,
      statusText: 'x',
      rounds: 3,
      nodes: Array.from({ length: 60 }, (_, i) => ({
        key: `n${i}`,
        kind: 'review' as const,
        lane: 'review' as const,
        label: `Review r${i}`,
        title: huge,
        state: 'done' as const,
        rawState: 'done',
        canFocus: false,
        summary: huge,
        blocking: [huge, huge, huge]
      })),
      events: Array.from({ length: 100 }, (_, i) => ({ key: `e${i}`, at: i, kind: 'message' as const, tone: 'neutral' as const, title: 'm', detail: huge }))
    },
    error: null,
    warnings: []
  }
  const fitted = main.fitSnapshot(body, main.LIMITS.maxSnapshotBytes)
  assert.ok(main.utf8Bytes(JSON.stringify(fitted)) <= main.LIMITS.maxSnapshotBytes)
  assert.ok(fitted.warnings.length > 0)
  assert.equal(main.utf8Bytes('测a'), 4)
})

test('B8: cached worker-show never overrides fresh liveness / terminal state', async () => {
  const raw = reviewRunningRaw() as unknown as Json
  const fixList = (state: Json) => {
    const w = raw.workerList.result.workers.find((x: Json) => x.dispatchId === FIX1)
    Object.assign(w, state)
  }
  fixList({ liveness: 'live', terminalState: 'retained' })
  const log: string[][] = []
  main.setQueryRunnerForTests(fixtureRunner(log, runningOverride(raw)))
  const worker = await mountWorker(main, { host: mockHost({ results: { 'agents.list': { agents: [] } } }) })
  const first = (await worker.request('devloop.snapshot', {})) as Snapshot
  assert.equal(first.run?.nodes.find((n) => n.dispatchId === FIX1)?.canFocus, true)
  // The terminal is released afterwards; the settled worker-show (retained) stays cached.
  fixList({ liveness: 'exited', terminalState: 'released' })
  const shows = log.filter((a) => a[1] === 'worker-show' && a[3] === FIX1).length
  const second = (await worker.request('devloop.snapshot', { force: true })) as Snapshot
  assert.equal(log.filter((a) => a[1] === 'worker-show' && a[3] === FIX1).length, shows, 'worker-show came from the cache')
  assert.equal(second.run?.nodes.find((n) => n.dispatchId === FIX1)?.canFocus, false)
  await finish(worker)
})
