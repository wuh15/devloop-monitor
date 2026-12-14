// Parser tests on CLI output of a complete dev-loop run (real shapes, synthetic text).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildRunModel,
  parseBranchCommit,
  parsePayload,
  parseRunList,
  parseTests,
  parseVerdict,
  pickRun,
  runIsActive,
  visibleRuns,
  type FlowNode
} from '../src/model.ts'
import { CODER, completeRaw, FIX1, fixture, REVIEW1, REVIEW2, reviewRunningRaw, RUN_ID, waitingRaw } from './fixtures.ts'

const work = (nodes: FlowNode[]) => nodes.filter((n) => n.kind !== 'escalation' && n.kind !== 'coordinator')

test('run list: legacy runs hidden, newest non-legacy run picked by default', () => {
  const runs = parseRunList(fixture('run-list'))
  assert.deepEqual(
    runs.map((r) => [r.id, r.legacy]),
    [
      [RUN_ID, false],
      ['run_legacy_local', true]
    ]
  )
  assert.deepEqual(visibleRuns(runs).map((r) => r.id), [RUN_ID])
  assert.equal(pickRun(runs, null)?.id, RUN_ID)
  assert.equal(pickRun(runs, 'run_gone')?.id, RUN_ID)
  assert.equal(pickRun([], null), null)
})

test('round attribution: coder, review r1, fix after review 1 (titled "review 第 1 轮"), review r2', () => {
  const model = buildRunModel(completeRaw())
  assert.equal(model.nodes[0].kind, 'coordinator')
  assert.match(model.nodes[0].title, /todo-app parser/)
  assert.deepEqual(
    work(model.nodes).map((n) => [n.dispatchId, n.kind, n.label, n.round ?? null]),
    [
      [CODER, 'coder', 'Coder', null],
      [REVIEW1, 'review', 'Review r1', 1],
      [FIX1, 'fix', 'Fix after review 1', 1],
      [REVIEW2, 'review', 'Review r2', 2]
    ]
  )
  const fix = model.nodes.find((n) => n.dispatchId === FIX1)!
  assert.equal(fix.title, 'review 第 1 轮')
  assert.equal(fix.lane, 'coder', 'the follow-up fix is drawn in the coder lane')
  assert.equal(model.rounds, 2)
  assert.equal(model.status, 'done')
  assert.equal(model.statusText, 'PASS after 2 review rounds')
})

test('worker_done parsing: branch, commit, files, verdicts and BLOCKING items', () => {
  const model = buildRunModel(completeRaw())
  const by = (id: string) => model.nodes.find((n) => n.dispatchId === id)!
  assert.equal(by(CODER).branch, 'fix/example')
  assert.equal(by(CODER).commit, 'cc1c4c37f')
  assert.equal(by(CODER).files?.length, 5)
  assert.equal(by(CODER).tests, '291 passed')
  assert.equal(by(FIX1).commit, '633fc18a1')
  assert.equal(by(FIX1).branch, 'fix/example')

  const r1 = by(REVIEW1)
  assert.equal(r1.verdict, 'CHANGES_REQUESTED')
  assert.equal(r1.blocking?.length, 2)
  assert.match(r1.blocking![0], /^src\/parser\.ts:559/)
  assert.match(r1.blocking![1], /^src\/parser\.ts:918/)
  assert.equal(r1.suggestions?.length, 1)
  assert.equal(r1.branch, undefined, 'reviews carry no branch')

  const r2 = by(REVIEW2)
  assert.equal(r2.verdict, 'PASS')
  assert.deepEqual(r2.blocking, [])
  assert.deepEqual(r2.suggestions, [])
  assert.ok(r2.doneAt && r2.startedAt && r2.doneAt > r2.startedAt)
})

test('every fixture worker settled: states done, terminals focusable only while retained', () => {
  const model = buildRunModel(completeRaw())
  for (const n of work(model.nodes)) assert.equal(n.state, 'done', n.label)
  const by = (id: string) => model.nodes.find((n) => n.dispatchId === id)!
  assert.equal(by(REVIEW1).canFocus, false, 'released terminal')
  assert.equal(by(FIX1).canFocus, true, 'retained terminal')
  // The coder dispatch handed its terminal on; its worker_done names the terminal it used.
  assert.equal(by(CODER).terminal, 'term_3a5a5074-8df8-4c4d-8e0c-817e66c047b0')
})

test('escalation: permission wait attached to the coder and answered by the coordinator', () => {
  const model = buildRunModel(completeRaw())
  const esc = model.nodes.filter((n) => n.kind === 'escalation')
  assert.equal(esc.length, 1)
  assert.equal(esc[0].parentKey, CODER)
  assert.equal(esc[0].escalation?.kind, 'permission')
  assert.equal(esc[0].escalation?.open, false)
  assert.match(esc[0].escalation!.reason, /^Allow Bash\?/)
  assert.match(esc[0].escalation!.answer!, /^deny by coordinator: No heredocs/)
  // Placed right after its coder card.
  const i = model.nodes.findIndex((n) => n.dispatchId === CODER)
  assert.equal(model.nodes[i + 1].kind, 'escalation')
})

test('open escalation puts the worker and the run in waiting', () => {
  const model = buildRunModel(waitingRaw())
  const coder = model.nodes.find((n) => n.kind === 'coder')!
  assert.equal(coder.state, 'waiting')
  const esc = model.nodes.find((n) => n.kind === 'escalation')!
  assert.equal(esc.escalation?.open, true)
  assert.equal(esc.state, 'waiting')
  assert.equal(model.status, 'waiting')
})

test('in-progress review: running node, run status names it', () => {
  const model = buildRunModel(reviewRunningRaw())
  const r2 = model.nodes.find((n) => n.dispatchId === REVIEW2)!
  assert.equal(r2.state, 'running')
  assert.equal(r2.verdict, undefined)
  assert.equal(model.status, 'running')
  assert.equal(model.statusText, 'Review r2 running')
  assert.equal(r2.startedAt, Date.parse('2026-12-14T04:00:04Z'), 'starts when the fix reported')
})

test('live agent status: a blocked agent shows as waiting', () => {
  const raw = reviewRunningRaw()
  raw.agents = { 'term_60c3ddbd-f835-422b-9eb4-bb310be7ccb9': { state: 'blocked', at: 1 } }
  const r2 = buildRunModel(raw).nodes.find((n) => n.dispatchId === REVIEW2)!
  assert.equal(r2.state, 'waiting')
  assert.match(r2.rawState, /agent blocked/)
})

test('events newest first with verdicts, worker_done, escalation and its answer', () => {
  const model = buildRunModel(completeRaw())
  assert.deepEqual(
    model.events.map((e) => [e.kind, e.title]),
    [
      ['verdict', 'Review r2: PASS'],
      ['worker_done', 'Fix after review 1 done fix/example@633fc18a1'],
      ['verdict', 'Review r1: CHANGES_REQUESTED (2 blocking)'],
      ['worker_done', 'Coder done fix/example@cc1c4c37f'],
      ['answered', 'Approval deny by coordinator'],
      ['escalation', 'Coder: waiting for permission (answered)']
    ]
  )
})

test('follow-up merge works without worker-show (handedOnTo absent): title-only attribution degrades', () => {
  const raw = completeRaw()
  raw.workerShows = {}
  const model = buildRunModel(raw)
  // Without followUpOf the fix's title "review 第 1 轮" reads as a review; it must not throw.
  assert.equal(work(model.nodes).length, 4)
  assert.equal(model.nodes.find((n) => n.dispatchId === REVIEW2)!.verdict, 'PASS')
})

test('handedOnTo alone also marks the follow-up as a fix', () => {
  const raw = completeRaw()
  const shows = raw.workerShows as Record<string, any>
  delete shows[FIX1].result.followUpOf
  const fix = buildRunModel(raw).nodes.find((n) => n.dispatchId === FIX1)!
  assert.equal(fix.kind, 'fix')
  assert.equal(fix.label, 'Fix after review 1')
})

test('unknown shapes degrade gracefully and never throw', () => {
  for (const bad of [undefined, null, 42, 'x', [], { result: { tasks: 'nope', workers: [null, 1, {}] } }]) {
    const model = buildRunModel({ runId: 'run_x', taskList: bad, workerList: bad, inbox: bad, workerShows: { a: bad } as never })
    assert.equal(model.nodes[0].kind, 'coordinator')
  }
  const odd = buildRunModel({
    runId: 'run_y',
    taskList: { result: { tasks: [{ id: 't1', title: 'something else', status: 'weird' }] } },
    workerList: { result: { workers: [{ dispatchId: 'd1', taskId: 't1', state: 'mystery' }] } }
  })
  const node = odd.nodes[1]
  assert.equal(node.title, 'something else')
  assert.equal(node.state, 'unknown')
  assert.match(node.rawState, /mystery/)
  assert.deepEqual(parseRunList({ result: { runs: [{ objective: 'no id' }, 3, { id: 'r' }] } }), [{ id: 'r', objective: '', legacy: false }])
})

test('verdict trailer variants', () => {
  assert.equal(parseVerdict('no trailer'), null)
  assert.deepEqual(parseVerdict('x\nVERDICT: PASS\nBLOCKING: none\nSUGGESTIONS: none'), { verdict: 'PASS', blocking: [], suggestions: [] })
  assert.deepEqual(parseVerdict('**VERDICT:** CHANGES_REQUESTED\nBLOCKING:\n- a.py:1 broken\n- b.py:2 missing test\nSUGGESTIONS: 无'), {
    verdict: 'CHANGES_REQUESTED',
    blocking: ['a.py:1 broken', 'b.py:2 missing test'],
    suggestions: []
  })
  assert.deepEqual(parseVerdict('VERDICT: changes requested\nBLOCKING: one; two\nSUGGESTIONS: three')?.blocking, ['one', 'two'])
  assert.equal(parseVerdict('VERDICT: changes requested')?.verdict, 'CHANGES_REQUESTED')
})

test('branch/commit/tests/payload helpers', () => {
  assert.deepEqual(parseBranchCommit('fix/a-b committed abc1234', ''), { branch: 'fix/a-b', commit: 'abc1234' })
  assert.deepEqual(parseBranchCommit('', 'The branch of the code is fine'), { branch: undefined, commit: undefined })
  assert.deepEqual(parseBranchCommit('', 'Branch `feat/x`, commit `0123abcd`'), { branch: 'feat/x', commit: '0123abcd' })
  assert.equal(parseTests('3 failed, 10 passed'), '10 passed, 3 failed')
  assert.equal(parseTests('302 项通过'), '302 passed')
  assert.equal(parseTests('nothing'), undefined)
  assert.deepEqual(parsePayload('{"a":1}'), { a: 1 })
  assert.deepEqual(parsePayload('{bad'), {})
  assert.deepEqual(parsePayload({ b: 2 }), { b: 2 })
})

// ---------------------------------------------------------------- review r1 BLOCKING regressions

type Json = Record<string, any>
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const R2_TERMINAL = 'term_60c3ddbd-f835-422b-9eb4-bb310be7ccb9'

test('B1: a live-state worker whose process is lost or exited is failed, not running', () => {
  for (const liveness of ['lost', 'exited']) {
    const raw = reviewRunningRaw() as unknown as Json
    raw.workerList.result.workers.find((w: Json) => w.dispatchId === REVIEW2).liveness = liveness
    const model = buildRunModel(raw)
    assert.equal(model.nodes.find((n) => n.dispatchId === REVIEW2)!.state, 'failed', liveness)
    assert.equal(model.status, 'failed')
    assert.equal(model.statusText, 'Review r2 failed')
  }
})

test('B1: a ready coder whose worker_done says outcome=failed is failed', () => {
  const raw = waitingRaw() as unknown as Json
  raw.inbox.result.messages = [
    {
      id: 'msg_done_failed',
      type: 'worker_done',
      subject: 'could not build',
      body: 'Build fails on main.',
      payload: JSON.stringify({ taskId: 'task_f776925b997e', dispatchId: CODER, outcome: 'failed' }),
      created_at: '2026-12-14T03:50:00Z',
      sequence: 2
    }
  ]
  const model = buildRunModel(raw)
  assert.equal(model.nodes.find((n) => n.dispatchId === CODER)!.state, 'failed')
  assert.equal(model.status, 'failed')
})

test('B1: a fix that fails after CHANGES_REQUESTED is not shown as "waiting for the fix"', () => {
  const raw = clone(completeRaw()) as unknown as Json
  // Keep coder, review r1 and the fix; the fix dispatch failed.
  raw.taskList.result.tasks = raw.taskList.result.tasks.slice(0, 3)
  raw.workerList.result.workers = raw.workerList.result.workers.filter((w: Json) => w.dispatchId !== REVIEW2)
  raw.workerList.result.workers.find((w: Json) => w.dispatchId === FIX1).state = 'failed'
  raw.inbox.result.messages = raw.inbox.result.messages.filter((m: Json) => m.sequence <= 4)
  const model = buildRunModel(raw)
  assert.equal(model.nodes.find((n) => n.dispatchId === FIX1)!.state, 'failed')
  assert.equal(model.status, 'failed')
  assert.equal(model.statusText, 'Fix after review 1 failed')
  // And when the fix succeeded the run waits for the next review, not for the fix.
  raw.workerList.result.workers.find((w: Json) => w.dispatchId === FIX1).state = 'succeeded'
  raw.inbox.result.messages = clone(completeRaw() as unknown as Json).inbox.result.messages.filter((m: Json) => m.sequence <= 5)
  assert.equal(buildRunModel(raw).statusText, 'Fix after review 1 done: waiting for review r2')
})

test('B1: an approval without a recorded answer stops waiting once the dispatch finished', () => {
  const raw = clone(completeRaw()) as unknown as Json
  raw.inbox.result.messages = raw.inbox.result.messages.filter((m: Json) => m.sequence !== 2) // drop the answer
  const esc = buildRunModel(raw).nodes.find((n) => n.kind === 'escalation')!
  assert.equal(esc.escalation?.open, false)
  assert.equal(esc.state, 'done')
  assert.match(esc.escalation!.answer!, /reported afterwards|dispatch finished/)
})

test('B1: a stop escalation closes when the agent is working again since', () => {
  const raw = reviewRunningRaw() as unknown as Json
  raw.inbox.result.messages.push({
    id: 'msg_stop_r2',
    type: 'escalation',
    subject: 'Worker stopped without worker_done',
    body: 'stopped',
    payload: JSON.stringify({ dispatchId: REVIEW2, stopReason: 'idle' }),
    created_at: '2026-12-14T04:02:00Z',
    sequence: 7
  })
  const stopped = buildRunModel(raw)
  assert.equal(stopped.nodes.find((n) => n.kind === 'escalation' && n.parentKey === REVIEW2)!.escalation?.open, true)
  assert.equal(stopped.status, 'waiting')
  raw.agents = { [R2_TERMINAL]: { state: 'working', at: Date.parse('2026-12-14T04:03:00Z') } }
  const resumed = buildRunModel(raw)
  assert.equal(resumed.nodes.find((n) => n.kind === 'escalation' && n.parentKey === REVIEW2)!.escalation?.open, false)
  assert.equal(resumed.statusText, 'Review r2 running')
})

test('B2: the last formal trailer wins over a quoted earlier verdict', () => {
  const body = [
    'Earlier round said:',
    '> VERDICT: PASS',
    '> BLOCKING: none',
    'But this round found a regression.',
    'VERDICT: CHANGES_REQUESTED',
    'BLOCKING: panel.tsx:75 watch never retries',
    'SUGGESTIONS: none'
  ].join(String.fromCharCode(10))
  assert.deepEqual(parseVerdict(body), { verdict: 'CHANGES_REQUESTED', blocking: ['panel.tsx:75 watch never retries'], suggestions: [] })
  const twice = ['VERDICT: PASS', 'BLOCKING: none', 'SUGGESTIONS: none', '', 'Revised:', 'VERDICT: CHANGES_REQUESTED', 'BLOCKING: a; b', 'SUGGESTIONS: c'].join(String.fromCharCode(10))
  assert.deepEqual(parseVerdict(twice), { verdict: 'CHANGES_REQUESTED', blocking: ['a', 'b'], suggestions: ['c'] })
  assert.equal(parseVerdict('> VERDICT: PASS'), null, 'only a quoted verdict is not a formal one')

  const raw = clone(completeRaw()) as unknown as Json
  const r2 = raw.inbox.result.messages.find((m: Json) => m.sequence === 6)
  r2.body = body
  const model = buildRunModel(raw)
  assert.equal(model.nodes.find((n) => n.dispatchId === REVIEW2)!.verdict, 'CHANGES_REQUESTED')
  assert.notEqual(model.status, 'done')
  assert.equal(model.statusText, 'Changes requested (1 blocking): waiting for the fix')
})

test('B4: newest ACTIVE run is the default; activity comes from task-list statuses', () => {
  const runs = [
    { id: 'run_new', objective: 'new, finished', legacy: false },
    { id: 'run_old', objective: 'old, active', legacy: false },
    { id: 'run_legacy', objective: '', legacy: true }
  ]
  assert.equal(runIsActive({ result: { tasks: [{ status: 'completed' }, { status: 'completed' }] } }), false)
  assert.equal(runIsActive({ result: { tasks: [{ status: 'completed' }, { status: 'dispatched' }] } }), true)
  assert.equal(runIsActive({ result: { tasks: [] } }), false)
  assert.equal(runIsActive({ result: {} }), null)
  const activity = new Map([
    ['run_new', false],
    ['run_old', true]
  ])
  assert.equal(pickRun(runs, null, activity)?.id, 'run_old')
  assert.equal(pickRun(runs, null, new Map([['run_new', false]]))?.id, 'run_new', 'none active: newest')
  assert.equal(pickRun(runs, 'run_new', activity)?.id, 'run_new', 'a pick wins')
})

test('B8: fresh worker-list liveness / terminal state beats a cached worker-show', () => {
  const raw = clone(completeRaw()) as unknown as Json
  const w = raw.workerList.result.workers.find((x: Json) => x.dispatchId === FIX1)
  Object.assign(w, { liveness: 'exited', terminalState: 'released' })
  // worker-show (cached from an earlier poll) still says retained.
  assert.equal(raw.workerShows[FIX1].result.terminalState, 'retained')
  const fix = buildRunModel(raw).nodes.find((n) => n.dispatchId === FIX1)!
  assert.equal(fix.canFocus, false)
  assert.match(fix.rawState, /exited/)
})

test('a finished node never takes its start time from a live agent (shared terminal)', () => {
  const raw = completeRaw()
  raw.agents = { 'term_3a5a5074-8df8-4c4d-8e0c-817e66c047b0': { state: 'working', at: Date.parse('2026-12-14T05:00:00Z') } }
  const coder = buildRunModel(raw).nodes.find((n) => n.dispatchId === CODER)!
  assert.equal(coder.state, 'done')
  assert.equal(coder.startedAt, undefined)
})
