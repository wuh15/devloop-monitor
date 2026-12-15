// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { afterEach, assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import type { Snapshot } from './model.ts'
import { completeRaw, reviewRunningRaw, RUN_ID, snapshotOf, waitingRaw } from '../test/fixtures.ts'

type Json = Record<string, unknown>

// Short retry pauses so the watch loop's retries happen within a test.
panel.RETRY.baseMs = 10
panel.RETRY.maxMs = 40
panel.RETRY.idleMs = 10

const idle = () => ({ snapshot: null, again: false })
// These tests cover the one-run view; the all-runs view has its own tests (panel.overview.test.tsx).
const SINGLE = { workspace: { viewMode: 'single' } }

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

async function until(cond: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    await view?.rerender() // the test tree redraws on acts; async updates need a rerender
    if (cond()) return
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('draws the complete run as a flow with verdicts, blocking items and events', async () => {
  const snap = snapshotOf(completeRaw())
  const host = mockHost({ requests: { 'devloop.snapshot': () => snap, 'devloop.watch': idle } })
  view = await mount(panel, { host, persisted: SINGLE })
  for (const label of ['Coordinator', 'Coder', 'Review r1', 'Fix after review 1', 'Review r2', 'Waiting for permission']) {
    assert.ok(view.find({ text: label }), `card ${label}`)
  }
  assert.ok(view.find({ text: 'PASS after 2 review rounds' }))
  assert.ok(view.find({ text: 'CHANGES_REQUESTED' }))
  assert.ok(view.find({ text: '2 blocking' }))
  assert.ok(view.find({ text: /fix\/example@633fc18a1/ }))
  assert.ok(view.find({ text: 'Review r2: PASS' }), 'event log')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('clicking a node focuses its terminal through the worker', async () => {
  const focused: string[] = []
  const snap = snapshotOf(completeRaw())
  const host = mockHost({
    requests: {
      'devloop.snapshot': () => snap,
      'devloop.watch': idle,
      'devloop.focus': ({ terminalId }) => {
        focused.push(terminalId)
        return { focused: false, error: 'action_failed' }
      }
    }
  })
  view = await mount(panel, { host, persisted: SINGLE })
  await view.press({ label: 'Focus Fix after review 1 terminal' })
  assert.deepEqual(focused, ['term_3a5a5074-8df8-4c4d-8e0c-817e66c047b0'])
  assert.ok(view.find({ text: /Terminal of Fix after review 1 is not available/ }))
  assert.equal(view.find({ label: 'Focus Review r1 terminal' }), null, 'released terminals have no focus button')
})

test('worker posts update the flow: running review, then waiting', async () => {
  const host = mockHost({ requests: { 'devloop.snapshot': () => snapshotOf(reviewRunningRaw(), 1), 'devloop.watch': idle } })
  view = await mount(panel, { host, persisted: SINGLE })
  assert.ok(view.find({ text: 'Review r2 running' }))
  await view.post('devloop.changed', snapshotOf(waitingRaw(), 2))
  assert.ok(view.find({ text: '1 worker waiting for a person' }))
  // An older snapshot never replaces a newer one.
  await view.post('devloop.changed', snapshotOf(completeRaw(), 1))
  assert.ok(view.find({ text: '1 worker waiting for a person' }))
})

test('empty state', async () => {
  const empty = { ...snapshotOf(null), runs: [], runId: null, defaultRunId: null }
  view = await mount(panel, { host: mockHost({ requests: { 'devloop.snapshot': () => empty, 'devloop.watch': idle } }), persisted: SINGLE })
  assert.ok(view.find({ type: 'EmptyState' }))
  assert.equal(view.find({ type: 'Select', label: 'Run' }), null, 'no run picker without runs')
})

test('a query error is shown as an error, not as "no runs"', async () => {
  const failed = { ...snapshotOf(null), run: null, error: 'run-list failed: spawn ENOENT' }
  view = await mount(panel, { host: mockHost({ requests: { 'devloop.snapshot': () => failed, 'devloop.watch': idle } }), persisted: SINGLE })
  assert.ok(view.find({ text: /run-list failed: spawn ENOENT/ }))
  assert.equal(view.find({ type: 'EmptyState' }), null)
})

// Review r1 BLOCKING 3: a failed watch must be retried, and Refresh must re-query and resubscribe.
test('a failed watch is retried with backoff and live updates resume', async () => {
  let calls = 0
  const host = mockHost({
    requests: {
      'devloop.snapshot': () => snapshotOf(reviewRunningRaw(), 1),
      'devloop.watch': () => {
        calls++
        if (calls === 1) throw hostError('unavailable')
        if (calls === 2) return { snapshot: snapshotOf(completeRaw(), 2), again: true }
        return idle()
      }
    }
  })
  view = await mount(panel, { host, persisted: SINGLE })
  await until(() => calls >= 3)
  await until(() => !!view?.find({ text: 'PASS after 2 review rounds' }))
  assert.equal(view.find({ text: /Live updates interrupted/ }), null, 'the note clears once updates resume')
})

test('Refresh re-queries the CLI (force) and restarts the watch', async () => {
  const snapshotInputs: unknown[] = []
  let watches = 0
  const host = mockHost({
    requests: {
      'devloop.snapshot': (input) => {
        snapshotInputs.push(input)
        return snapshotOf(completeRaw(), snapshotInputs.length)
      },
      'devloop.watch': () => {
        watches++
        throw hostError('timeout')
      }
    }
  })
  view = await mount(panel, { host, persisted: SINGLE })
  await until(() => !!view?.find({ text: /Live updates interrupted/ }))
  const before = watches
  await view.press({ label: 'Refresh' })
  assert.deepEqual(snapshotInputs[snapshotInputs.length - 1], { runId: null, force: true })
  await until(() => watches > before)
})

// Review r1 BLOCKING 4: in auto mode only the worker's default run is shown.
test('auto mode ignores snapshots of a run another panel picked', async () => {
  const host = mockHost({ requests: { 'devloop.snapshot': () => snapshotOf(completeRaw(), 1), 'devloop.watch': idle } })
  view = await mount(panel, { host, persisted: SINGLE })
  const other: Snapshot = {
    ...snapshotOf(waitingRaw(), 5),
    runId: 'run_other',
    defaultRunId: RUN_ID,
    runs: [...snapshotOf(null).runs, { id: 'run_other', objective: 'other', legacy: false }]
  }
  await view.post('devloop.changed', other)
  assert.ok(view.find({ text: 'PASS after 2 review rounds' }), 'still the default run')
  assert.equal(panel.wantedRun(other, null), RUN_ID)
  assert.equal(panel.wantedRun(other, 'run_other'), 'run_other')
  assert.equal(panel.wantedRun(other, 'run_gone'), RUN_ID, 'a picked run that disappeared falls back to the default')
})

// Review round 2 C1: a restarted worker (new instance) replaces what the panel shows, even with a
// lower version, and the watch asks the new instance from its own count.
test('C1: a restarted worker’s lower version replaces the old one and resets the watch since', async () => {
  const watchInputs: Json[] = []
  let restarted = false
  const host = mockHost({
    requests: {
      'devloop.snapshot': () => ({ ...snapshotOf(reviewRunningRaw(), 6), instance: 'old' }),
      'devloop.watch': (input) => {
        watchInputs.push(input as Json)
        if (!restarted) {
          restarted = true
          return { snapshot: { ...snapshotOf(completeRaw(), 1), instance: 'new' }, again: true }
        }
        return idle()
      }
    }
  })
  view = await mount(panel, { host, persisted: SINGLE })
  await until(() => watchInputs.length >= 2)
  await until(() => !!view?.find({ text: 'PASS after 2 review rounds' }))
  assert.deepEqual(watchInputs[0], { runId: null, since: 6, instance: 'old', shown: RUN_ID })
  assert.deepEqual(watchInputs[1], { runId: null, since: 1, instance: 'new', shown: RUN_ID })
  // Later versions of the new instance keep updating it.
  await view.post('devloop.changed', { ...snapshotOf(completeRaw(), 2), instance: 'new' })
  assert.ok(view.find({ text: 'PASS after 2 review rounds' }))
})

// Review round 2 C2: answers for another run never make the watch spin.
test('C2: a watch answer for another run advances since and is not re-requested in a tight loop', async () => {
  const watchInputs: Json[] = []
  const foreign: Snapshot = {
    ...snapshotOf(waitingRaw(), 9),
    runId: 'run_other',
    defaultRunId: RUN_ID,
    runs: [...snapshotOf(null).runs, { id: 'run_other', objective: 'other', legacy: false }]
  }
  const host = mockHost({
    requests: {
      'devloop.snapshot': () => snapshotOf(completeRaw(), 1),
      'devloop.watch': (input) => {
        watchInputs.push(input as Json)
        return { snapshot: foreign, again: true } // a misbehaving worker answering at once, forever
      }
    }
  })
  view = await mount(panel, { host, persisted: SINGLE })
  await new Promise((r) => setTimeout(r, 200))
  await view.rerender()
  assert.ok(view.find({ text: 'PASS after 2 review rounds' }), 'still showing its own run')
  assert.equal(watchInputs[watchInputs.length - 1].since, 9, 'since moved past the foreign version')
  assert.ok(watchInputs.length <= 200 / panel.RETRY.idleMs + 2, `${watchInputs.length} watches in 200 ms`)
})

// Review round 3 D2: the default run switching to a run with an OLDER version still replaces the
// view, and the next watch says which run is shown.
test('D2: a lower-version snapshot of the new default run replaces the shown run', async () => {
  const watchInputs: Json[] = []
  const runs = [...snapshotOf(null).runs, { id: 'run_b', objective: 'run b', legacy: false }]
  const a2: Snapshot = { ...snapshotOf(reviewRunningRaw(), 2), runs }
  const b1: Snapshot = { ...snapshotOf(completeRaw(), 1), runId: 'run_b', defaultRunId: 'run_b', runs }
  let answered = false
  const host = mockHost({
    requests: {
      'devloop.snapshot': () => a2,
      'devloop.watch': (input) => {
        watchInputs.push(input as Json)
        if (answered) return idle()
        answered = true
        return { snapshot: b1, again: true }
      }
    }
  })
  view = await mount(panel, { host, persisted: SINGLE })
  await until(() => watchInputs.length >= 2)
  await until(() => !!view?.find({ text: 'PASS after 2 review rounds' }))
  assert.equal(watchInputs[0].shown, RUN_ID)
  assert.equal(watchInputs[1].shown, 'run_b')
})
