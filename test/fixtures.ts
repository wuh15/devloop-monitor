// CLI output (real shapes, synthetic text) of one complete dev-loop run (2 review rounds, the first CHANGES_REQUESTED with 2
// BLOCKING, the second PASS, plus an answered approval escalation), and variants derived from it.
import { readFileSync } from 'node:fs'
import { buildRunModel, parseRunList, pickRun, visibleRuns, type RawRunData, type Snapshot } from '../src/model.ts'

export const RUN_ID = 'run_b592312a2d54'
export const CODER = 'ctx_46fb7ecf2ef7'
export const REVIEW1 = 'ctx_de89f27645ed'
export const FIX1 = 'ctx_663805ecc261'
export const REVIEW2 = 'ctx_50db5091b1f2'
export const DISPATCHES = [CODER, REVIEW1, FIX1, REVIEW2]

type Json = Record<string, any>

export function fixture(name: string): Json {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as Json
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

/** The CLI answer for one allowlisted argv, from the fixtures. */
export function answerFor(args: readonly string[]): unknown {
  const [, sub] = args
  if (sub === 'run-list') return fixture('run-list')
  if (sub === 'task-list') return fixture('task-list')
  if (sub === 'worker-list') return fixture('worker-list')
  if (sub === 'inbox') return fixture('inbox')
  if (sub === 'worker-show') return fixture(`worker-show-${args[3]}`)
  throw new Error(`no fixture for ${args.join(' ')}`)
}

export function completeRaw(): RawRunData {
  const runs = parseRunList(fixture('run-list'))
  const workerShows: Record<string, unknown> = {}
  for (const id of DISPATCHES) workerShows[id] = fixture(`worker-show-${id}`)
  return {
    runId: RUN_ID,
    objective: runs.find((r) => r.id === RUN_ID)?.objective,
    taskList: fixture('task-list'),
    workerList: fixture('worker-list'),
    workerShows,
    inbox: fixture('inbox')
  }
}

/** Review round 2 still running: its worker is live and its worker_done has not arrived. */
export function reviewRunningRaw(): RawRunData {
  const raw = clone(completeRaw()) as RawRunData & Json
  const w = raw.workerList.result.workers.find((x: Json) => x.dispatchId === REVIEW2)
  Object.assign(w, { state: 'ready', outcome: 'in_progress', liveness: 'live', terminalState: 'retained' })
  Object.assign((raw.workerShows as Json)[REVIEW2].result, { state: 'ready', stage: 'input_accepted', liveness: 'live', terminalState: 'retained' })
  raw.taskList.result.tasks[3].status = 'dispatched'
  raw.inbox.result.messages = raw.inbox.result.messages.filter((m: Json) => m.sequence !== 6)
  return raw
}

/** Only the coder, waiting for permission (the escalation not answered yet). */
export function waitingRaw(): RawRunData {
  const raw = clone(completeRaw()) as RawRunData & Json
  raw.taskList.result.tasks = raw.taskList.result.tasks.slice(0, 1)
  raw.taskList.result.tasks[0].status = 'dispatched'
  raw.workerList.result.workers = raw.workerList.result.workers
    .filter((x: Json) => x.dispatchId === CODER)
    .map((x: Json) => ({ ...x, state: 'ready', outcome: 'in_progress', liveness: 'live', terminal: 'term_3a5a5074-8df8-4c4d-8e0c-817e66c047b0', terminalState: 'retained' }))
  raw.workerShows = { [CODER]: { ok: true, result: { dispatchId: CODER, taskId: 'task_f776925b997e', state: 'ready', stage: 'input_accepted', liveness: 'live' } } }
  raw.inbox.result.messages = raw.inbox.result.messages.filter((m: Json) => m.sequence === 1)
  return raw
}

export function snapshotOf(raw: RawRunData | null, version = 1): Snapshot {
  const runs = parseRunList(fixture('run-list'))
  return JSON.parse(
    JSON.stringify({
      instance: 'fixture',
      version,
      fetchedAt: Date.parse('2026-12-14T04:05:00Z'),
      runs: visibleRuns(runs),
      runId: raw ? raw.runId : (pickRun(runs, null)?.id ?? null),
      defaultRunId: raw ? raw.runId : (pickRun(runs, null)?.id ?? null),
      run: raw ? buildRunModel(raw) : null,
      error: null,
      warnings: []
    })
  ) as Snapshot
}
