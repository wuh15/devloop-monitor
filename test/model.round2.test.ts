// Review round 2 regressions (model side): C5 ids, C6 odd statuses, C7 lost waiting workers,
// and the Markdown-marked trailer fields.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildRunModel, parseRunList, parseVerdict, pickRun, runIsActive } from '../src/model.ts'
import { CODER, waitingRaw } from './fixtures.ts'

type Json = Record<string, any>

test('C5: run ids the allowlist refuses are dropped; long objectives are cut', () => {
  const runs = parseRunList({
    result: {
      runs: [
        { id: 'x'.repeat(100_000), objective: 'huge id' },
        { id: 'run;rm', objective: 'bad chars' },
        { id: 'run_ok', objective: '测'.repeat(10_000) }
      ]
    }
  })
  assert.deepEqual(runs.map((r) => r.id), ['run_ok'])
  assert.ok(runs[0].objective.length <= 300)
})

test('C6: non-string or missing task statuses are unknown, never active, and never throw', () => {
  assert.equal(runIsActive({ result: { tasks: [{ status: { toString: 'ok' } }] } }), null)
  assert.equal(runIsActive({ result: { tasks: [{ title: 'no status' }] } }), null)
  assert.equal(runIsActive({ result: { tasks: [{ status: 'completed' }, { status: 42 }] } }), null)
  assert.equal(runIsActive({ result: { tasks: [{ status: 'completed' }, { status: null }, { status: 'dispatched' }] } }), true)
  assert.equal(runIsActive({ result: { tasks: [{ status: 'completed' }] } }), false)
  // Unknown activity is not "active" when picking the default run.
  const runs = parseRunList({ result: { runs: [{ id: 'run_odd' }, { id: 'run_real' }] } })
  assert.equal(pickRun(runs, null, new Map([['run_real', true]]))?.id, 'run_real')
  // An odd status in the run itself still renders.
  const model = buildRunModel({
    runId: 'run_odd',
    taskList: { result: { tasks: [{ id: 't', title: 'coder: x', status: { toString: 'ok' } }] } },
    workerList: { result: { workers: [{ dispatchId: 'd', taskId: 't', state: { toString: 'ok' } }] } }
  })
  assert.equal(model.nodes.length, 2)
})

test('C7: a worker whose process is lost or exited is no longer "waiting for a person"', () => {
  for (const liveness of ['lost', 'exited']) {
    const raw = waitingRaw() as unknown as Json
    raw.workerList.result.workers[0].liveness = liveness
    const model = buildRunModel(raw)
    const esc = model.nodes.find((n) => n.kind === 'escalation')!
    assert.equal(esc.escalation?.open, false, liveness)
    assert.match(esc.escalation!.answer!, new RegExp(`worker process ${liveness}`))
    assert.equal(model.nodes.find((n) => n.dispatchId === CODER)!.state, 'failed')
    assert.equal(model.status, 'failed')
    assert.equal(model.statusText, 'Coder failed')
  }
  // Still live: still waiting.
  assert.equal(buildRunModel(waitingRaw()).status, 'waiting')
})

test('suggestion: Markdown markers around trailer fields and values are stripped', () => {
  assert.deepEqual(parseVerdict('**VERDICT:** PASS\n**BLOCKING:** none\n**SUGGESTIONS:** none'), { verdict: 'PASS', blocking: [], suggestions: [] })
  assert.deepEqual(parseVerdict('VERDICT: **CHANGES_REQUESTED**\n__BLOCKING__: **a.ts:1 broken**; b.ts:2 missing\n**SUGGESTIONS**: **none**'), {
    verdict: 'CHANGES_REQUESTED',
    blocking: ['a.ts:1 broken', 'b.ts:2 missing'],
    suggestions: []
  })
})
