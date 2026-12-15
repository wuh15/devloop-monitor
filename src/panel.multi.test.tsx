// Several panels (windows / workspaces): the picked run is remembered per workspace.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import type { Snapshot } from './model.ts'
import { completeRaw, RUN_ID, snapshotOf } from '../test/fixtures.ts'

panel.RETRY.idleMs = 10
const idle = () => ({ snapshot: null, again: false })
let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

function hostRecording(inputs: unknown[]) {
  const runs = [...snapshotOf(null).runs, { id: 'run_other', objective: 'other run', legacy: false }]
  return mockHost({
    requests: {
      'devloop.snapshot': (input) => {
        inputs.push(input)
        const runId = (input as { runId?: string | null }).runId
        const snap: Snapshot = { ...snapshotOf(completeRaw(), 1), runs }
        return runId === 'run_other' ? { ...snap, runId: 'run_other' } : snap
      },
      'devloop.watch': idle
    }
  })
}

test('the pick is restored from this workspace, not from another one’s pick', async () => {
  const inputs: unknown[] = []
  view = await mount(panel, { host: hostRecording(inputs), persisted: { workspace: { pickedRun: 'run_other', viewMode: 'single' } } })
  assert.deepEqual(inputs[0], { runId: 'run_other', force: false })

  // A pick stored under the old plugin-wide scope no longer applies to this workspace.
  await view.unmount()
  const inputs2: unknown[] = []
  view = await mount(panel, { host: hostRecording(inputs2), persisted: { plugin: { pickedRun: 'run_other' }, workspace: { viewMode: 'single' } } })
  assert.deepEqual(inputs2[0], { runId: null, force: false }, 'auto mode')
})

test('picking a run stores it for this workspace only', async () => {
  const inputs: unknown[] = []
  view = await mount(panel, { host: hostRecording(inputs), persisted: { workspace: { viewMode: 'single' } } })
  await view.select({ label: 'Run' }, 'run_other')
  assert.equal(view.persisted.workspace.pickedRun, 'run_other')
  assert.equal(view.persisted.plugin.pickedRun, undefined)
  assert.deepEqual(inputs[inputs.length - 1], { runId: 'run_other', force: false })
  assert.ok(RUN_ID)
})
