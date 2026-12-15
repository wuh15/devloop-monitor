// Pure parser: raw `orca orchestration ... --json` output in, a dev-loop flow model out.
// No Orca or Node APIs here, so tests can feed it fixtures directly. It must never throw on
// unknown shapes: anything it cannot place degrades to a generic node with the raw title/state.
import { isValidId } from './allowlist.ts'

export type DisplayState = 'running' | 'waiting' | 'done' | 'failed' | 'pending' | 'unknown'
export type NodeKind = 'coordinator' | 'coder' | 'fix' | 'review' | 'worker' | 'escalation'
export type Lane = 'coordinator' | 'coder' | 'review' | 'worker' | 'escalation'

export interface RunSummary {
  id: string
  objective: string
  legacy: boolean
  /** Whether the run has unfinished tasks, when the worker probed it (absent: not probed). */
  active?: boolean
}

export interface EscalationInfo {
  kind: 'permission' | 'stopped'
  reason: string
  open: boolean
  answer?: string
}

export interface FlowNode {
  key: string
  kind: NodeKind
  lane: Lane
  label: string
  title: string
  state: DisplayState
  rawState: string
  dispatchId?: string
  taskId?: string
  agent?: string
  terminal?: string
  canFocus: boolean
  round?: number
  branch?: string
  commit?: string
  files?: string[]
  tests?: string
  verdict?: string
  blocking?: string[]
  suggestions?: string[]
  subject?: string
  summary?: string
  startedAt?: number
  doneAt?: number
  escalation?: EscalationInfo
  parentKey?: string
}

export type EventKind = 'worker_done' | 'verdict' | 'escalation' | 'answered' | 'message'
export type EventTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface LogEvent {
  key: string
  at: number
  kind: EventKind
  tone: EventTone
  title: string
  detail?: string
  nodeKey?: string
}

export interface RunModel {
  id: string
  objective: string
  status: DisplayState
  statusText: string
  rounds: number
  nodes: FlowNode[]
  events: LogEvent[]
}

export interface Snapshot {
  /** Id of the worker process that made it; versions only compare within one instance. */
  instance: string
  version: number
  fetchedAt: number
  runs: RunSummary[]
  runId: string | null
  /** The run the worker shows when none is picked (newest active run); panels in auto mode follow it. */
  defaultRunId: string | null
  run: RunModel | null
  error: string | null
  warnings: string[]
}

export interface AgentLive {
  state: string
  at?: number
}

export interface RawRunData {
  runId: string
  objective?: string
  taskList?: unknown
  workerList?: unknown
  workerShows?: Record<string, unknown>
  inbox?: unknown
  /** Live agent status by terminal id (agents.list / agent.status.changed). */
  agents?: Record<string, AgentLive>
}

// ---------------------------------------------------------------- safe accessors

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const obj = (v: unknown): Obj => (isObj(v) ? v : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

export function excerpt(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/** `{ ok, result }` envelopes unwrap to `result`; anything else is taken as the result. */
export function unwrap(json: unknown): Obj {
  const o = obj(json)
  return isObj(o.result) ? o.result : o
}

/** Payloads arrive as JSON strings (sometimes already objects). */
export function parsePayload(payload: unknown): Obj {
  if (isObj(payload)) return payload
  if (typeof payload !== 'string' || payload.length === 0) return {}
  try {
    return obj(JSON.parse(payload))
  } catch {
    return {}
  }
}

function parseTime(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v !== 'string') return undefined
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : undefined
}

// ---------------------------------------------------------------- runs

export function parseRunList(json: unknown): RunSummary[] {
  const runs: RunSummary[] = []
  for (const r of arr(unwrap(json).runs)) {
    const o = obj(r)
    const id = str(o.id)
    // Ids the CLI allowlist would refuse can never be queried; they are not shown either.
    if (!isValidId(id)) continue
    runs.push({ id, objective: excerpt(str(o.objective), 300) ?? '', legacy: o.legacy === true })
  }
  return runs
}

/** Visible runs: legacy runs hidden. Order kept (the CLI lists newest first). */
export function visibleRuns(runs: RunSummary[]): RunSummary[] {
  return runs.filter((r) => !r.legacy)
}

/** Statuses of a task that is finished; any other status counts as active. */
export const FINISHED_TASK = new Set(['completed', 'complete', 'done', 'succeeded', 'success', 'failed', 'cancelled', 'canceled', 'abandoned', 'closed'])

/** Whether a run still has work going on, from its task-list answer; null when unknown. */
export function runIsActive(taskList: unknown): boolean | null {
  const tasks = unwrap(taskList).tasks
  if (!Array.isArray(tasks)) return null
  let unknown = false
  for (const t of tasks) {
    const status = obj(t).status
    // Only a string status says anything; other shapes (missing, objects) are unknown.
    if (typeof status !== 'string' || status.length === 0) {
      unknown = true
      continue
    }
    if (!FINISHED_TASK.has(status.toLowerCase())) return true
  }
  return unknown ? null : false
}

/**
 * The run to show: the preferred one when it still exists, else the newest non-legacy run that
 * `activity` marks active, else the newest non-legacy run.
 */
export function pickRun(runs: RunSummary[], preferred?: string | null, activity?: ReadonlyMap<string, boolean>): RunSummary | null {
  if (preferred) {
    const hit = runs.find((r) => r.id === preferred)
    if (hit) return hit
  }
  const visible = visibleRuns(runs)
  return (activity && visible.find((r) => activity.get(r.id) === true)) || visible[0] || null
}

// ---------------------------------------------------------------- worker_done parsing

export interface VerdictBlock {
  verdict: string
  blocking: string[]
  suggestions: string[]
}

const NONE_RE = /^(none|n\/a|na|nil|null|无|没有|-+|—+)\.?$/i

/**
 * Markdown emphasis or code markers around a value (`**none**`, `` `x` ``), only where the same
 * marker opens and closes it: `__init__.py:12` and `_private` keep their underscores.
 */
export function stripMarkers(text: string): string {
  let out = text.trim()
  for (;;) {
    const m = /^(\*\*|__|\*|_|`)([\s\S]*)$/.exec(out)
    if (!m || m[2].length < m[1].length || !m[2].endsWith(m[1])) return out
    const inner = m[2].slice(0, m[2].length - m[1].length)
    // A bare dunder name (`__init__`) is a name, not bold text.
    if (m[1] === '__' && /^[A-Za-z0-9]+$/.test(inner)) return out
    if (inner.trim().length === 0) return out
    out = inner.trim()
  }
}

/** An empty value however it is marked up: `none`, `**none**`, `__none__`, `` `none` ``. */
const isNone = (text: string): boolean => NONE_RE.test(text.replace(/[*_`]/g, '').trim())

/**
 * A trailer line wrapped as a whole in one marker pair (`**BLOCKING: none**`, `` `VERDICT: PASS` ``),
 * unwrapped. A line whose marker also appears inside (`**BLOCKING:** **x**`) is left alone.
 */
function unwrapLine(line: string): string {
  const m = /^(\s*)(\*\*|__|\*|_|`)(.*)\2\s*$/.exec(line)
  if (!m || m[3].includes(m[2]) || !/^\s*(VERDICT|BLOCKING|SUGGESTIONS)\s*[:：]/i.test(m[3])) return line
  return m[1] + m[3]
}

function splitItems(section: string): string[] {
  const text = stripMarkers(section)
  if (!text || isNone(text)) return []
  let parts: string[]
  if (/\n\s*(?:[-*•]|\d+[.)、])\s+/.test(`\n${text}`)) {
    parts = `\n${text}`.split(/\n\s*(?:[-*•]|\d+[.)、])\s+/)
  } else {
    parts = text.split(/[；;]\s*|\n+/)
  }
  return parts
    .map((p) => stripMarkers(p.replace(/\s+/g, ' ')))
    .filter((p) => p.length > 0 && !isNone(p))
    .map((p) => excerpt(p, 400) ?? p)
}

const TRAILER_LINE = /^[ \t*_`]*(VERDICT|BLOCKING|SUGGESTIONS)[*_`]*\s*[:：][*_`]*\s*(.*)$/i
const QUOTED_LINE = /^\s*>/

/**
 * The `VERDICT: / BLOCKING: / SUGGESTIONS:` trailer of a review's worker_done, if any. The last
 * unquoted VERDICT line is the formal one (a body may quote an earlier verdict); BLOCKING and
 * SUGGESTIONS are read from the same trailer, after it.
 */
export function parseVerdict(body: string | undefined): VerdictBlock | null {
  if (!body) return null
  const lines = body.split(/\r?\n/).map(unwrapLine)
  let start = -1
  lines.forEach((line, i) => {
    if (!QUOTED_LINE.test(line) && TRAILER_LINE.exec(line)?.[1].toUpperCase() === 'VERDICT') start = i
  })
  if (start < 0) return null
  const fields: Record<string, string[]> = {}
  let current: string | null = null
  for (const line of lines.slice(start)) {
    if (QUOTED_LINE.test(line)) {
      current = null
      continue
    }
    const m = TRAILER_LINE.exec(line)
    if (m) {
      const name = m[1].toUpperCase()
      if (fields[name]) break // a second trailer field of the same name ends this trailer
      fields[name] = [m[2]]
      current = name
    } else if (current && current !== 'VERDICT') {
      fields[current].push(line)
    }
  }
  const head = (fields.VERDICT?.[0] ?? '').replace(/^[\s*_`]+/, '')
  const word = /^[A-Za-z][A-Za-z _-]*/.exec(head)?.[0] ?? ''
  const verdict = word.trim().toUpperCase().replace(/[\s-]+/g, '_')
  if (!verdict) return null
  const section = (name: string): string => (fields[name] ?? []).join('\n')
  return { verdict, blocking: splitItems(section('BLOCKING')), suggestions: splitItems(section('SUGGESTIONS')) }
}

const BRANCH_WORDS = new Set(['main', 'master', 'develop', 'dev', 'trunk'])
function plausibleBranch(name: string): boolean {
  return /[/\-_]/.test(name) || /\d/.test(name) || BRANCH_WORDS.has(name)
}

/** Branch and commit named in a coder's worker_done subject/body. */
export function parseBranchCommit(subject: string | undefined, body: string | undefined): { branch?: string; commit?: string } {
  const texts = [body ?? '', subject ?? '']
  let branch: string | undefined
  let commit: string | undefined
  for (const t of texts) {
    if (!branch) {
      const re = /\bbranch\b\s*[:=]?\s*`?([\w.\-/]+[\w])`?/gi
      for (let m = re.exec(t); m && !branch; m = re.exec(t)) if (plausibleBranch(m[1])) branch = m[1]
    }
    if (!branch) {
      const m = /\bon\s+`?([\w.-]+\/[\w.\-/]*[\w])`?/i.exec(t) ?? /^`?([\w.-]+\/[\w.\-/]*[\w])`?\s+committed\b/i.exec(t)
      if (m) branch = m[1]
    }
    if (!commit) {
      const m = /\bcommit(?:ted)?\b\s*[:=]?\s*`?([0-9a-f]{7,40})\b/i.exec(t)
      if (m) commit = m[1]
    }
  }
  return { branch, commit }
}

/** "302 passed" / "302 项通过" style test summary, if present. */
export function parseTests(body: string | undefined): string | undefined {
  if (!body) return undefined
  // Only a failure count in the same phrase ("3 failed, 291 passed" / "291 passed, 3 failed").
  const both = /(\d+)\s+failed,\s*(\d+)\s+passed|(\d+)\s+passed,\s*(\d+)\s+failed/i.exec(body)
  if (both) return both[1] ? `${both[2]} passed, ${both[1]} failed` : `${both[3]} passed, ${both[4]} failed`
  const m = /(\d+)\s*(?:tests?\s+)?(passed|项通过|通过)/i.exec(body)
  return m ? `${m[1]} passed` : undefined
}

// ---------------------------------------------------------------- messages

interface Msg {
  id: string
  type: string
  subject: string
  body: string
  payload: Obj
  at: number
  seq: number
  from?: string
}

function parseMessages(inbox: unknown): Msg[] {
  const out: Msg[] = []
  arr(unwrap(inbox).messages).forEach((raw, i) => {
    const o = obj(raw)
    out.push({
      id: str(o.id) ?? `msg-${i}`,
      type: str(o.type) ?? 'message',
      subject: str(o.subject) ?? '',
      body: typeof o.body === 'string' ? o.body : '',
      payload: parsePayload(o.payload),
      at: parseTime(o.created_at) ?? parseTime(o.createdAt) ?? 0,
      seq: typeof o.sequence === 'number' ? o.sequence : 0,
      from: str(o.from_handle) ?? str(o.from)
    })
  })
  return out.sort((a, b) => a.at - b.at || a.seq - b.seq)
}

// ---------------------------------------------------------------- dispatch records

interface Rec {
  key: string
  dispatchId?: string
  taskId?: string
  title: string
  taskStatus?: string
  state?: string
  outcome?: string
  liveness?: string
  stage?: string
  activity?: string
  waitingOnHuman?: unknown
  agent?: string
  terminal?: string
  terminalState?: string
  followUpOf?: string
  handedOnTo?: string
  order: number
  dones: Msg[]
  escalations: Msg[]
  firstAt?: number
}

const CODER_TITLE = /^\s*coder\s*[:：]/i
const REVIEW_ROUND_TITLE = /^\s*review(?:er)?\s*r(\d+)\b/i
const REVIEW_TITLE = /^\s*(?:review(?:er)?|评审|审查|复审)/i

const DONE_STATES = new Set(['succeeded', 'success', 'completed', 'complete', 'done', 'finished'])
const FAILED_STATES = new Set([
  'failed',
  'failure',
  'error',
  'errored',
  'cancelled',
  'canceled',
  'abandoned',
  'stopped',
  'timeout',
  'timed_out',
  'killed',
  'rejected'
])
const RUNNING_STATES = new Set([
  'ready',
  'running',
  'dispatched',
  'started',
  'in_progress',
  'working',
  'active',
  'launching',
  'starting',
  'input_accepted',
  'assigned'
])
const PENDING_STATES = new Set(['pending', 'queued', 'created', 'open', 'todo', 'blocked_on_dependency'])

function buildRecords(data: RawRunData): Rec[] {
  const tasks = arr(unwrap(data.taskList).tasks).map(obj)
  const workers = arr(unwrap(data.workerList).workers).map(obj)
  const shows = data.workerShows ?? {}
  const taskIndex = new Map<string, number>()
  tasks.forEach((t, i) => {
    const id = str(t.id)
    if (id) taskIndex.set(id, i)
  })
  const byDispatch = new Map<string, Rec>()
  const recs: Rec[] = []
  const add = (dispatchId: string, w: Obj, fallbackOrder: number): void => {
    if (byDispatch.has(dispatchId)) return
    const show = unwrap(shows[dispatchId])
    const taskId = str(w.taskId) ?? str(show.taskId)
    const task = tasks.find((t) => str(t.id) === taskId) ?? {}
    const rec: Rec = {
      key: dispatchId,
      dispatchId,
      taskId,
      title: str(task.title) ?? str(show.title) ?? str(w.title) ?? taskId ?? dispatchId,
      taskStatus: str(task.status),
      // worker-list is re-read every poll; a worker-show may be cached, so the list wins for
      // everything that changes over a dispatch's life (state, liveness, terminal).
      state: str(w.state) ?? str(show.state),
      outcome: str(w.outcome) ?? str(show.outcome),
      liveness: str(w.liveness) ?? str(show.liveness),
      stage: str(show.stage),
      activity: str(show.activity),
      waitingOnHuman: show.waitingOnHuman,
      agent: str(w.agent) ?? str(show.agent),
      terminal: str(w.terminal) ?? str(show.terminal) ?? str(task.assignee),
      terminalState: str(w.terminalState) ?? str(show.terminalState),
      followUpOf: str(show.followUpOf) ?? str(w.followUpOf),
      handedOnTo: str(show.handedOnTo) ?? str(w.handedOnTo),
      order: taskId !== undefined && taskIndex.has(taskId) ? (taskIndex.get(taskId) as number) : fallbackOrder,
      dones: [],
      escalations: []
    }
    byDispatch.set(dispatchId, rec)
    recs.push(rec)
  }
  // worker-list is newest first; tasks without an index sort after the indexed ones.
  workers.forEach((w, i) => {
    const id = str(w.dispatchId)
    if (id) add(id, w, 1000 + (workers.length - i))
  })
  tasks.forEach((t, i) => {
    const id = str(t.dispatchId)
    if (id) add(id, { taskId: t.id }, i)
  })
  // Tasks with no dispatch yet.
  tasks.forEach((t, i) => {
    const id = str(t.id)
    if (!id || recs.some((r) => r.taskId === id)) return
    recs.push({
      key: id,
      taskId: id,
      title: str(t.title) ?? id,
      taskStatus: str(t.status),
      terminal: str(t.assignee),
      order: i,
      dones: [],
      escalations: []
    })
  })
  // handedOnTo is the inverse of followUpOf.
  for (const r of recs) {
    const next = r.handedOnTo ? byDispatch.get(r.handedOnTo) : undefined
    if (next && !next.followUpOf && next !== r) next.followUpOf = r.dispatchId
  }
  return recs
}

function attribute(recs: Rec[], msgs: Msg[]): Msg[] {
  const unattributed: Msg[] = []
  const byDispatch = new Map(recs.filter((r) => r.dispatchId).map((r) => [r.dispatchId as string, r]))
  for (const m of msgs) {
    const approvalWorker = obj(obj(m.payload.approval).worker)
    const dispatchId = str(m.payload.dispatchId) ?? str(approvalWorker.dispatchId)
    const taskId = str(m.payload.taskId) ?? str(approvalWorker.taskId)
    let rec = dispatchId ? byDispatch.get(dispatchId) : undefined
    if (!rec && taskId) rec = [...recs].reverse().find((r) => r.taskId === taskId)
    if (!rec && m.from) {
      const same = recs.filter((r) => r.terminal === m.from).sort((a, b) => a.order - b.order)
      rec = same[same.length - 1]
    }
    if (!rec) {
      unattributed.push(m)
      continue
    }
    if (rec.firstAt === undefined) rec.firstAt = m.at
    if (m.type === 'worker_done') rec.dones.push(m)
    else if (m.type === 'escalation') rec.escalations.push(m)
  }
  return unattributed
}

// ---------------------------------------------------------------- classification

type BaseKind = { kind: 'coder' | 'review' | 'worker' | 'fix'; titleRound?: number }

function lastVerdict(r: Rec): VerdictBlock | null {
  for (let i = r.dones.length - 1; i >= 0; i--) {
    const v = parseVerdict(r.dones[i].body)
    if (v) return v
  }
  return null
}

function baseKind(r: Rec): BaseKind {
  const round = REVIEW_ROUND_TITLE.exec(r.title)
  if (CODER_TITLE.test(r.title)) return { kind: 'coder' }
  if (round) return { kind: 'review', titleRound: Number(round[1]) }
  if (lastVerdict(r)) return { kind: 'review' }
  if (REVIEW_TITLE.test(r.title)) return { kind: 'review' }
  return { kind: 'worker' }
}

interface Classified {
  rec: Rec
  kind: 'coder' | 'fix' | 'review' | 'worker'
  round?: number
  label: string
  followUpRoot?: Rec
}

function classify(recs: Rec[]): Classified[] {
  const byDispatch = new Map(recs.filter((r) => r.dispatchId).map((r) => [r.dispatchId as string, r]))
  const rootOf = (r: Rec): Rec | undefined => {
    let cur: Rec | undefined = r
    const seen = new Set<Rec>()
    while (cur?.followUpOf && !seen.has(cur)) {
      seen.add(cur)
      const parent = byDispatch.get(cur.followUpOf)
      if (!parent) return cur === r ? undefined : cur
      cur = parent
    }
    return cur === r ? undefined : cur
  }
  const sorted = [...recs].sort((a, b) => a.order - b.order || (a.firstAt ?? 0) - (b.firstAt ?? 0))
  const prelim = sorted.map((rec) => {
    const own = baseKind(rec)
    if (!rec.followUpOf) return { rec, own, root: undefined as Rec | undefined }
    return { rec, own, root: rootOf(rec) }
  })
  // No coder by title: the first plain worker is taken as the coder.
  if (!prelim.some((p) => !p.rec.followUpOf && p.own.kind === 'coder')) {
    const first = prelim.find((p) => !p.rec.followUpOf && p.own.kind === 'worker')
    if (first) first.own = { kind: 'coder' }
  }
  const kindOf = new Map<Rec, BaseKind>(prelim.map((p) => [p.rec, p.own]))
  const roundOf = new Map<Rec, number>()
  let lastRound = 0
  let fixCount = 0
  const out: Classified[] = []
  for (const p of prelim) {
    if (p.rec.followUpOf) {
      const rootKind = p.root ? kindOf.get(p.root)?.kind : undefined
      if (rootKind === 'review' && p.root) {
        const round = roundOf.get(p.root)
        out.push({ rec: p.rec, kind: 'review', round, label: `Review r${round ?? '?'} (follow-up)`, followUpRoot: p.root })
        continue
      }
      if (rootKind === 'coder' || rootKind === undefined || rootKind === 'fix') {
        // A follow-up of the coder (or of an unknown dispatch) is a fix, unless it reports a verdict.
        if (rootKind === undefined && p.own.kind === 'review' && lastVerdict(p.rec)) {
          // falls through to the review branch below
        } else {
          fixCount++
          const label = lastRound > 0 ? `Fix after review ${lastRound}` : `Fix ${fixCount}`
          out.push({ rec: p.rec, kind: 'fix', round: lastRound || undefined, label, followUpRoot: p.root })
          continue
        }
      }
      if (rootKind === 'worker') {
        out.push({ rec: p.rec, kind: 'worker', label: 'Follow-up', followUpRoot: p.root })
        continue
      }
    }
    if (p.own.kind === 'coder') {
      out.push({ rec: p.rec, kind: 'coder', label: 'Coder' })
    } else if (p.own.kind === 'review') {
      const round = p.own.titleRound ?? lastRound + 1
      lastRound = Math.max(lastRound, round)
      roundOf.set(p.rec, round)
      out.push({ rec: p.rec, kind: 'review', round, label: `Review r${round}` })
    } else {
      out.push({ rec: p.rec, kind: 'worker', label: 'Worker' })
    }
  }
  return out
}

// ---------------------------------------------------------------- state

const LOST_LIVENESS = new Set(['lost', 'exited', 'dead', 'gone', 'missing'])

function escalationOf(m: Msg, later: Msg[], rec: Rec | undefined, recDone: boolean, live: AgentLive | undefined): EscalationInfo {
  const p = m.payload
  const approval = obj(p.approval)
  const summary = obj(approval.summary)
  const approvalId = str(approval.approvalId)
  const stopReason = str(p.stopReason)
  const permission =
    approvalId !== undefined || stopReason === 'needs-input' || /permission|approval/i.test(m.subject)
  let reason: string
  if (permission) {
    const title = str(summary.title) ?? m.subject
    const detail = excerpt(str(summary.detail), 140)
    reason = detail ? `${title} ${detail}` : title
  } else {
    reason = [stopReason, m.subject].filter(Boolean).join(': ') || 'stopped without worker_done'
  }
  let open = true
  let answer: string | undefined
  if (approvalId) {
    if (str(approval.state) && str(approval.state) !== 'open') open = false
    const answered = later.find((x) => {
      const a = obj(x.payload.approval)
      return str(a.approvalId) === approvalId && str(a.state) !== 'open'
    })
    if (answered) {
      open = false
      const outcome = obj(obj(answered.payload.approval).outcome)
      const decision = str(outcome.decision)
      const by = str(outcome.by)
      const why = excerpt(str(outcome.reason), 160)
      answer = [decision && by ? `${decision} by ${by}` : (decision ?? answered.subject), why].filter(Boolean).join(': ')
    }
  }
  if (open) {
    // No answer recorded, but the wait is over: the worker reported, its dispatch settled, its
    // process is gone (nobody can answer it any more), or (for a stop) its agent works again.
    const reported = rec?.dones.some((d) => d.at >= m.at) ?? false
    const lost = !!rec?.liveness && LOST_LIVENESS.has(rec.liveness.toLowerCase())
    const resumed = !permission && live?.state === 'working' && (live.at ?? 0) > m.at
    if (reported || recDone || lost || resumed) {
      open = false
      answer = reported
        ? 'worker reported afterwards'
        : recDone
          ? 'dispatch finished'
          : lost
            ? `worker process ${rec?.liveness}: no longer waiting`
            : 'agent working again'
    }
  }
  return { kind: permission ? 'permission' : 'stopped', reason: excerpt(reason, 220) ?? reason, open, answer }
}

function recState(rec: Rec, openEscalation: boolean, live: AgentLive | undefined): DisplayState {
  const raw = (rec.state ?? '').toLowerCase()
  const lastDone = rec.dones[rec.dones.length - 1]
  const doneOutcome = lastDone ? str(lastDone.payload.outcome)?.toLowerCase() : undefined
  const doneFailed = doneOutcome !== undefined && FAILED_STATES.has(doneOutcome)
  if (FAILED_STATES.has(raw)) return 'failed'
  if (DONE_STATES.has(raw)) return doneFailed ? 'failed' : 'done'
  if (openEscalation) return 'waiting'
  // A worker_done ends the dispatch even while its state still reads ready / in_progress.
  if (lastDone) return doneFailed ? 'failed' : 'done'
  const liveState = live?.state?.toLowerCase()
  const runningish = RUNNING_STATES.has(raw) || rec.outcome === 'in_progress'
  if (runningish) {
    // Its process is gone without a worker_done: it will not report.
    if (rec.liveness && LOST_LIVENESS.has(rec.liveness.toLowerCase())) return 'failed'
    if (liveState === 'blocked' || liveState === 'waiting') return 'waiting'
    if (rec.waitingOnHuman === true || rec.waitingOnHuman === 'yes') return 'waiting'
    return 'running'
  }
  if (!rec.dispatchId) {
    const ts = (rec.taskStatus ?? '').toLowerCase()
    if (DONE_STATES.has(ts)) return 'done'
    if (FAILED_STATES.has(ts)) return 'failed'
    if (RUNNING_STATES.has(ts)) return 'running'
    if (PENDING_STATES.has(ts) || !ts) return 'pending'
    return 'unknown'
  }
  if (PENDING_STATES.has(raw)) return 'pending'
  return 'unknown'
}

function rawStateText(rec: Rec, live: AgentLive | undefined): string {
  const parts = [rec.state ?? rec.taskStatus, rec.outcome && rec.outcome !== rec.state ? rec.outcome : undefined, rec.liveness, rec.activity]
  if (live?.state) parts.push(`agent ${live.state}`)
  return parts.filter(Boolean).join(' · ') || 'unknown'
}

function canFocus(rec: Rec, terminal: string | undefined): boolean {
  if (!terminal) return false
  if (rec.terminalState === 'released') return false
  if (rec.liveness === 'exited' || rec.liveness === 'dead' || rec.liveness === 'gone') return false
  return true
}

// ---------------------------------------------------------------- build

export function buildRunModel(data: RawRunData): RunModel {
  const runId = data.runId
  const objective = data.objective ?? ''
  try {
    return buildRunModelUnsafe(data)
  } catch (err) {
    return {
      id: runId,
      objective,
      status: 'unknown',
      statusText: `Could not parse run: ${err instanceof Error ? err.message : String(err)}`,
      rounds: 0,
      nodes: [
        {
          key: 'coordinator',
          kind: 'coordinator',
          lane: 'coordinator',
          label: 'Coordinator',
          title: objective || runId,
          state: 'unknown',
          rawState: 'unknown',
          canFocus: false
        }
      ],
      events: []
    }
  }
}

function buildRunModelUnsafe(data: RawRunData): RunModel {
  const agents = data.agents ?? {}
  const recs = buildRecords(data)
  const msgs = parseMessages(data.inbox)
  const unattributed = attribute(recs, msgs)
  const classified = classify(recs)

  const nodes: FlowNode[] = []
  const events: LogEvent[] = []
  const nodeKeyOfRec = new Map<Rec, string>()
  let prevDoneAt: number | undefined
  let rounds = 0

  for (const c of classified) {
    const rec = c.rec
    const lastDone = rec.dones[rec.dones.length - 1]
    const terminal = rec.terminal ?? lastDone?.from ?? rec.escalations[0]?.from
    const live = terminal ? agents[terminal] : undefined
    const recSettled = DONE_STATES.has((rec.state ?? '').toLowerCase()) || FAILED_STATES.has((rec.state ?? '').toLowerCase())
    const escInfos = rec.escalations.map((m) => ({
      m,
      info: escalationOf(m, msgs.filter((x) => x.at > m.at || (x.at === m.at && x.seq > m.seq)), rec, recSettled, live)
    }))
    const openEsc = escInfos.some((e) => e.info.open)
    const state = recState(rec, openEsc, live)
    const key = rec.key
    nodeKeyOfRec.set(rec, key)
    const lane: Lane = c.kind === 'fix' || c.kind === 'coder' ? 'coder' : c.kind === 'review' ? 'review' : 'worker'
    const node: FlowNode = {
      key,
      kind: c.kind,
      lane,
      label: c.label,
      title: rec.title,
      state,
      rawState: rawStateText(rec, live),
      dispatchId: rec.dispatchId,
      taskId: rec.taskId,
      agent: rec.agent,
      terminal,
      canFocus: canFocus(rec, terminal),
      round: c.round,
      // No start time in the CLI output: approximate with the previous step's finish.
      startedAt: prevDoneAt ?? (state === 'running' || state === 'waiting' ? live?.at : undefined)
    }
    if (lastDone) {
      node.doneAt = lastDone.at || undefined
      node.subject = excerpt(lastDone.subject, 200)
      node.summary = excerpt(lastDone.body.split(/^[ \t>*_`]*VERDICT\s*[:：]/im)[0], 360)
      const files = arr(lastDone.payload.filesModified).filter((f): f is string => typeof f === 'string')
      if (files.length) node.files = files.slice(0, 50)
      node.tests = parseTests(lastDone.body)
      if (c.kind === 'review') {
        const v = parseVerdict(lastDone.body)
        if (v) {
          node.verdict = v.verdict
          node.blocking = v.blocking
          node.suggestions = v.suggestions
        }
      } else {
        const bc = parseBranchCommit(lastDone.subject, lastDone.body)
        node.branch = bc.branch
        node.commit = bc.commit
      }
    }
    if (c.kind === 'review') {
      rounds = Math.max(rounds, c.round ?? 0)
    }
    nodes.push(node)
    if (state === 'done' || state === 'failed') prevDoneAt = node.doneAt ?? prevDoneAt

    // worker_done events
    rec.dones.forEach((d, i) => {
      const v = c.kind === 'review' ? parseVerdict(d.body) : null
      if (v) {
        const n = v.blocking.length
        events.push({
          key: `${d.id}`,
          at: d.at,
          kind: 'verdict',
          tone: v.verdict === 'PASS' ? 'success' : v.verdict === 'CHANGES_REQUESTED' ? 'warning' : 'neutral',
          title: `${c.label}: ${v.verdict}${n ? ` (${n} blocking)` : ''}`,
          detail: excerpt(d.subject, 200),
          nodeKey: key
        })
      } else {
        const bc = c.kind === 'review' ? {} : parseBranchCommit(d.subject, d.body)
        const where = bc.branch || bc.commit ? ` ${[bc.branch, bc.commit].filter(Boolean).join('@')}` : ''
        const failed = FAILED_STATES.has(str(d.payload.outcome)?.toLowerCase() ?? '')
        events.push({
          key: `${d.id}`,
          at: d.at,
          kind: 'worker_done',
          tone: failed ? 'danger' : 'accent',
          title: `${c.label} done${where}${i > 0 ? ` (#${i + 1})` : ''}`,
          detail: excerpt(d.subject, 200),
          nodeKey: key
        })
      }
    })

    for (const { m, info } of escInfos) {
      const escKey = `${key}:esc:${m.id}`
      nodes.push({
        key: escKey,
        kind: 'escalation',
        lane: 'escalation',
        label: info.kind === 'permission' ? 'Waiting for permission' : 'Stopped',
        title: m.subject,
        state: info.open ? 'waiting' : 'done',
        rawState: info.open ? 'open' : 'answered',
        terminal,
        canFocus: info.open && canFocus(rec, terminal),
        escalation: info,
        startedAt: m.at || undefined,
        parentKey: key
      })
      events.push({
        key: m.id,
        at: m.at,
        kind: 'escalation',
        tone: info.open ? 'danger' : 'warning',
        title: `${c.label}: ${info.kind === 'permission' ? 'waiting for permission' : 'stopped'}${info.open ? '' : ' (answered)'}`,
        detail: info.reason,
        nodeKey: escKey
      })
    }
  }

  // Status messages (approval answers etc.) and anything we could not attribute.
  for (const m of msgs) {
    if (m.type === 'worker_done' || m.type === 'escalation') {
      if (unattributed.includes(m)) {
        events.push({ key: m.id, at: m.at, kind: m.type === 'escalation' ? 'escalation' : 'worker_done', tone: 'neutral', title: m.subject || m.type, detail: excerpt(m.body, 200) })
      }
      continue
    }
    const approval = obj(m.payload.approval)
    if (str(approval.approvalId) && str(approval.state) !== 'open') {
      const outcome = obj(approval.outcome)
      events.push({
        key: m.id,
        at: m.at,
        kind: 'answered',
        tone: 'neutral',
        title: `Approval ${str(outcome.decision) ?? 'answered'}${str(outcome.by) ? ` by ${str(outcome.by)}` : ''}`,
        detail: excerpt(str(outcome.reason) ?? m.subject, 200)
      })
    } else {
      events.push({ key: m.id, at: m.at, kind: 'message', tone: 'neutral', title: m.subject || m.type, detail: excerpt(m.body, 200) })
    }
  }
  events.sort((a, b) => b.at - a.at)

  // Coordinator first, with the run's overall status.
  const work = nodes.filter((n) => n.kind !== 'escalation')
  const openEscalations = nodes.filter((n) => n.kind === 'escalation' && n.escalation?.open)
  const running = work.filter((n) => n.state === 'running')
  let status: DisplayState
  let statusText: string
  if (openEscalations.length) {
    status = 'waiting'
    statusText = `${openEscalations.length} worker${openEscalations.length > 1 ? 's' : ''} waiting for a person`
  } else if (running.length) {
    status = 'running'
    statusText = `${running.map((n) => n.label).join(', ')} running`
  } else if (work.some((n) => n.state === 'waiting')) {
    status = 'waiting'
    statusText = 'A worker is waiting for input'
  } else {
    // Nothing is running: the run is where its latest step left it, so an old verdict never
    // hides a later failure (a fix that failed after CHANGES_REQUESTED reads as failed).
    const last = work[work.length - 1]
    if (!last) {
      status = 'pending'
      statusText = 'No workers yet'
    } else if (last.state === 'failed') {
      status = 'failed'
      statusText = `${last.label} failed`
    } else if (last.kind === 'review' && last.state === 'done') {
      if (last.verdict === 'PASS') {
        status = 'done'
        statusText = `PASS after ${rounds} review round${rounds === 1 ? '' : 's'}`
      } else if (last.verdict === 'CHANGES_REQUESTED') {
        const blocking = last.blocking?.length ?? 0
        status = rounds >= 3 ? 'failed' : 'pending'
        statusText = rounds >= 3 ? `CHANGES_REQUESTED after ${rounds} rounds` : `Changes requested (${blocking} blocking): waiting for the fix`
      } else {
        status = 'unknown'
        statusText = last.verdict ? `${last.label}: ${last.verdict}` : `${last.label} finished without a verdict`
      }
    } else if ((last.kind === 'coder' || last.kind === 'fix') && last.state === 'done') {
      status = 'pending'
      statusText = `${last.label} done: waiting for review r${rounds + 1}`
    } else if (last.state === 'pending') {
      status = 'pending'
      statusText = `${last.label} not started`
    } else if (work.every((n) => n.state === 'done')) {
      status = 'done'
      statusText = 'All workers done'
    } else {
      status = 'unknown'
      statusText = 'Waiting for the coordinator'
    }
  }
  nodes.unshift({
    key: 'coordinator',
    kind: 'coordinator',
    lane: 'coordinator',
    label: 'Coordinator',
    title: data.objective || data.runId,
    state: status,
    rawState: statusText,
    canFocus: false
  })

  return { id: data.runId, objective: data.objective ?? '', status, statusText, rounds, nodes, events: events.slice(0, 100) }
}
