// The plugin's worker: polls the read-only `orca orchestration` queries while a panel is open,
// turns them into a flow model (src/model.ts) and pushes changes to the panels.
//
// A panel keeps a `devloop.watch` long poll pending while it is open; that pending request is the
// lease. When the last one ends (panel closed) the poll loop stops after a short grace period, and
// an idle worker is then stopped by Orca.
import type { OrcaWorkerApi } from 'orca/worker'
import type { OrcaQuery } from './allowlist.ts'
import { isValidId } from './allowlist.ts'
import {
  buildRunModel,
  excerpt,
  parseRunList,
  pickRun,
  runIsActive,
  unwrap,
  visibleRuns,
  type AgentLive,
  type RawRunData,
  type RunModel,
  type RunSummary,
  type Snapshot
} from './model.ts'
import { resolveOrcaPath, runOrcaQuery } from './orcaCli.ts'
import { WATCH_HOLD_MS } from './protocol.ts'

export type QueryRunner = (exe: string, query: OrcaQuery, signal?: AbortSignal) => Promise<unknown>

const defaultRunner: QueryRunner = (exe, query, signal) => runOrcaQuery(exe, query, { signal })
let queryRunner: QueryRunner = defaultRunner

/** Tests replace the CLI with fixtures; pass nothing to restore the real one. */
export function setQueryRunnerForTests(runner?: QueryRunner): void {
  queryRunner = runner ?? defaultRunner
}

export const LIMITS = {
  watchHoldMs: WATCH_HOLD_MS,
  graceMs: 5_000,
  maxWorkerShows: 24,
  maxSettledShows: 500,
  maxRunCaches: 8,
  /** How long a probed run counts as active / finished before it is probed again. */
  activityTtlMs: 15_000,
  inactiveTtlMs: 120_000,
  /** Activity probes run in batches of this size, newest runs first, until an active run is found. */
  maxActivityProbes: 5,
  /**
   * Overview (a panel showing every active run): this many newest runs are all probed, not only
   * the ones ahead of the first active run, so every active run among them is known.
   */
  maxOverviewRuns: 10,
  maxErrorChars: 500,
  maxRunsInSnapshot: 50,
  /** Coalesce posts: at most one per this interval, and at most `postWindowMax` per window. */
  postMinIntervalMs: 250,
  postWindowMs: 10_000,
  postWindowMax: 150,
  /** Orca caps a post at 256 KiB; stay well below it (UTF-8 bytes). */
  maxSnapshotBytes: 200 * 1024
}

const TERMINAL_ID = /^[A-Za-z0-9_.:-]{1,200}$/
const SETTLED = new Set(['succeeded', 'success', 'completed', 'done', 'failed', 'cancelled', 'canceled', 'abandoned'])

type Watcher = {
  panelId: string | null
  runId: string | null
  /** The run the panel shows now; a snapshot of another run is always news to it. */
  /** undefined: an old-format watch that did not say (versions alone decide). */
  shown: string | null | undefined
  since: number
  /** The panel shows every active run: activity of the newest runs must all be known. */
  overview: boolean
  resolve: (snapshot: Snapshot | null) => void
}

/**
 * Whether `s` is news to a panel that shows `shown` at version `since`. Without `shown` (an
 * old-format watch) only the version counts, so such a watch is never answered in a loop.
 */
const isNews = (s: Snapshot, shown: string | null | undefined, since: number): boolean =>
  s.version > since || (shown !== undefined && s.runId !== shown)
type SnapshotBody = Omit<Snapshot, 'version' | 'fetchedAt' | 'instance'>

interface RunCache {
  raw: RawRunData
  error: string | null
  snapshotKey: string
  snapshot: Snapshot
  terminals: Set<string>
}

const envOf = (): Record<string, string | undefined> =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}

/** UTF-8 byte length of a string. */
export function utf8Bytes(text: string): number {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length
  let n = 0
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}

/** Shrinks a snapshot body step by step until its JSON fits `maxBytes`. */
export function fitSnapshot(body: SnapshotBody, maxBytes: number): SnapshotBody {
  const size = (b: SnapshotBody) => utf8Bytes(JSON.stringify(b))
  if (size(body) <= maxBytes) return body
  const trimRun = (run: RunModel | null, events: number, text: number): RunModel | null =>
    run && {
      ...run,
      objective: excerpt(run.objective, text) ?? '',
      events: run.events.slice(0, events).map((e) => ({ ...e, detail: excerpt(e.detail, text) })),
      nodes: run.nodes.map((n) => ({
        ...n,
        title: excerpt(n.title, text) ?? '',
        summary: undefined,
        subject: excerpt(n.subject, text),
        files: n.files?.slice(0, 10),
        blocking: n.blocking?.map((b) => excerpt(b, text) ?? b),
        suggestions: n.suggestions?.map((b) => excerpt(b, text) ?? b),
        escalation: n.escalation && { ...n.escalation, reason: excerpt(n.escalation.reason, text) ?? '', answer: excerpt(n.escalation.answer, text) }
      }))
    }
  const keepRuns = (n: number, text: number) => {
    const runs = body.runs.slice(0, n).map((r) => ({ ...r, objective: excerpt(r.objective, text) ?? '' }))
    const selected = body.runs.find((r) => r.id === body.runId)
    return selected && !runs.some((r) => r.id === selected.id) ? [...runs, { ...selected, objective: excerpt(selected.objective, text) ?? '' }] : runs
  }
  const warnings = ['Snapshot trimmed to fit Orca’s message size limit']
  const error = excerpt(body.error ?? undefined, 300) ?? null
  const steps: SnapshotBody[] = [
    { ...body, warnings, error, runs: keepRuns(20, 80), run: trimRun(body.run, 60, 300) },
    { ...body, warnings, error, runs: keepRuns(10, 60), run: trimRun(body.run, 30, 160) },
    { ...body, warnings, error, runs: keepRuns(5, 40), run: trimRun(body.run, 10, 80) },
    { ...body, warnings, runs: keepRuns(5, 40), run: null, error: 'This run is too large to show' }
  ]
  for (const step of steps) if (size(step) <= maxBytes) return step
  // Last resort, re-checked like every other step: nothing but the run id.
  const minimal: SnapshotBody = {
    runs: [],
    runId: body.runId && body.runId.length <= 128 ? body.runId : null,
    defaultRunId: body.defaultRunId && body.defaultRunId.length <= 128 ? body.defaultRunId : null,
    run: null,
    error: 'Snapshot too large to show',
    warnings
  }
  return size(minimal) <= maxBytes ? minimal : { runs: [], runId: null, defaultRunId: null, run: null, error: 'Snapshot too large', warnings: [] }
}

/** A random id for this worker process, so panels can tell a restarted worker apart. */
function makeInstanceId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const stateOf = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Keeps only the worker-show fields that never change once a dispatch settled. */
function stableShow(show: unknown): unknown {
  const r = unwrap(show)
  const pick: Record<string, unknown> = {}
  for (const k of ['dispatchId', 'taskId', 'runId', 'followUpOf', 'handedOnTo', 'stage', 'state', 'title']) {
    if (r[k] !== undefined) pick[k] = r[k]
  }
  return { ok: true, result: pick }
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value as K)
}

class Monitor {
  private exe = resolveOrcaPath('', envOf())
  private pollMs = 3_000
  private runs: RunSummary[] = []
  private runsError: string | null = null
  private readonly caches = new Map<string, RunCache>()
  private readonly settledShows = new Map<string, unknown>()
  private readonly agents = new Map<string, AgentLive>()
  private readonly activity = new Map<string, { active: boolean; at: number }>()
  private readonly watchers = new Set<Watcher>()
  private version = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private kickTimer: ReturnType<typeof setTimeout> | null = null
  private postTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pendingPosts = new Set<string>()
  private postTimes: number[] = []
  private lastPostAt = 0
  private lastWatchEnd = 0
  /** Snapshot requests in flight; one whose signal aborted (panel closed) no longer counts. */
  private readonly demands = new Set<{ signal?: AbortSignal; overview?: boolean }>()
  private polling: Promise<void> | null = null
  /** Forced refreshes waiting for the running poll, merged into one. */
  private queued: { runIds: Set<string | null>; signals: (AbortSignal | undefined)[]; promise: Promise<void> } | null = null
  readonly instance = makeInstanceId()
  private stopped = false
  private readonly abort = new AbortController()

  constructor(private readonly orca: OrcaWorkerApi) {}

  async loadSettings(): Promise<void> {
    try {
      const all = (await this.orca.settings.get()) as Record<string, unknown>
      this.exe = resolveOrcaPath(all.orcaPath, envOf())
      const secs = Number(all.pollSeconds)
      this.pollMs = Number.isFinite(secs) ? Math.min(60, Math.max(1, Math.round(secs))) * 1000 : 3_000
    } catch (err) {
      this.orca.log(`settings unavailable, using defaults: ${String(err)}`)
    }
  }

  stats(): { caches: number; settledShows: number; agents: number; watchers: number } {
    return { caches: this.caches.size, settledShows: this.settledShows.size, agents: this.agents.size, watchers: this.watchers.size }
  }

  // ------------------------------------------------------------ panel requests

  /**
   * `force` re-queries the CLI (Refresh) instead of answering from the cache. Forced refreshes
   * that arrive while one is queued share it, and a queued one whose requests were all cancelled
   * (panel closed) is skipped.
   */
  async snapshot(runId: string | null | undefined, force: boolean, signal?: AbortSignal, overview = false): Promise<Snapshot> {
    const wanted = runId && isValidId(runId) ? runId : null
    if (!force) {
      const cached = this.currentSnapshot(wanted)
      // An overview needs the activity of the newest runs; a cache made without it is not enough.
      if (cached && (!overview || this.overviewKnown())) return cached
    }
    const demand = { signal, overview }
    this.demands.add(demand)
    try {
      await this.pollOnce([wanted], force, signal)
    } finally {
      this.demands.delete(demand)
    }
    return this.currentSnapshot(wanted) ?? this.emptySnapshot()
  }

  /** Tests: whether the poll loop would run now (a watch, the grace period or a live request). */
  leaseForTests(): boolean {
    return this.hasLease()
  }

  /** Tests: one regular (not forced) poll, as the 3-second loop runs it, on behalf of a request. */
  async pollForTests(runIds: (string | null)[] = [null], overview = false): Promise<void> {
    const demand = { overview }
    this.demands.add(demand)
    try {
      await this.pollOnce(runIds, false)
    } finally {
      this.demands.delete(demand)
    }
  }

  watch(
    runId: string | null | undefined,
    sinceInput: number,
    instance: string | null,
    shownInput: string | null | undefined,
    panelId: string | null,
    signal: AbortSignal,
    overview = false
  ): Promise<{ snapshot: Snapshot | null; again: boolean }> {
    const wanted = runId && isValidId(runId) ? runId : null
    // A `since` from another (earlier) worker instance says nothing about our versions.
    const since = instance === this.instance ? sinceInput : 0
    const shown = shownInput === undefined ? undefined : shownInput && isValidId(shownInput) ? shownInput : null
    const current = this.currentSnapshot(wanted)
    // News: a newer version, or a different run than the panel shows (the default switched).
    if (current && isNews(current, shown, since)) return Promise.resolve({ snapshot: current, again: true })
    return new Promise((resolve) => {
      let done = false
      const finish = (snapshot: Snapshot | null, again: boolean): void => {
        if (done) return
        done = true
        clearTimeout(hold)
        signal.removeEventListener('abort', onAbort)
        this.watchers.delete(watcher)
        // An answered or timed-out watch is re-issued at once: keep polling for a grace period.
        // A cancelled one (panel closed, or replaced by a new watch) gives no grace.
        if (!signal.aborted) this.lastWatchEnd = Date.now()
        resolve({ snapshot, again })
      }
      const onAbort = (): void => finish(null, false)
      const watcher: Watcher = { panelId, runId: wanted, shown, since, overview, resolve: (s) => finish(s, !this.stopped) }
      const hold = setTimeout(() => finish(null, !this.stopped), LIMITS.watchHoldMs)
      signal.addEventListener('abort', onAbort, { once: true })
      // This re-subscription is what the grace period waited for: it is used up, so if this watch
      // is cancelled (panel closed) polling stops at once instead of running out the old grace.
      this.lastWatchEnd = 0
      this.watchers.add(watcher)
      this.ensureLoop()
    })
  }

  async focus(terminalId: unknown): Promise<{ focused: boolean; error?: string }> {
    if (typeof terminalId !== 'string' || !TERMINAL_ID.test(terminalId)) return { focused: false, error: 'invalid terminal id' }
    try {
      const result = await this.orca.host.call('terminal.focus', { terminalId })
      return { focused: result.focused === true }
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'action_failed'
      return { focused: false, error: code }
    }
  }

  // ------------------------------------------------------------ agent status

  onAgentStatus(payload: { terminalId?: string; state: string; receivedAt: number; mainAgent?: { stateStartedAt: number } }): void {
    const terminalId = payload.terminalId
    if (!terminalId) return
    const runs = [...this.caches].filter(([, cache]) => cache.terminals.has(terminalId))
    if (runs.length === 0) return // not a worker of any run we show
    this.agents.set(terminalId, { state: payload.state, at: payload.mainAgent?.stateStartedAt ?? payload.receivedAt })
    for (const [runId, cache] of runs) {
      cache.raw = { ...cache.raw, agents: this.agentsFor(cache.terminals) }
      this.publish(runId, cache.raw, cache.error)
    }
    this.kick()
  }

  private agentsFor(terminals: Set<string>): Record<string, AgentLive> {
    const out: Record<string, AgentLive> = {}
    for (const t of terminals) {
      const a = this.agents.get(t)
      if (a) out[t] = a
    }
    return out
  }

  // ------------------------------------------------------------ loop

  /**
   * Someone still wants data: a panel holds a watch, one was answered moments ago (it is about to
   * re-issue it), or a snapshot request is waiting and was not cancelled. Checked before every
   * batch of CLI queries, so closing the last panel stops a poll between its steps.
   */
  private hasLease(): boolean {
    if (this.watchers.size > 0 || Date.now() - this.lastWatchEnd <= LIMITS.graceMs) return true
    for (const d of this.demands) if (!d.signal?.aborted) return true
    return false
  }

  private ensureLoop(): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => void this.tick(), 0)
  }

  /** An immediate refresh (agent status changed), only while a panel holds a lease. */
  private kick(): void {
    if (this.stopped || !this.timer || this.kickTimer || !this.hasLease()) return
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null
      if (!this.stopped && this.hasLease()) void this.pollOnce(this.watchedRuns())
    }, 300)
  }

  /** Whether a pending watch or request belongs to a panel that shows every active run. */
  private overviewWanted(): boolean {
    for (const w of this.watchers) if (w.overview) return true
    for (const d of this.demands) if (d.overview && !d.signal?.aborted) return true
    return false
  }

  /** Whether the activity of every run an overview covers has been probed (stale or not). */
  private overviewKnown(): boolean {
    return visibleRuns(this.runs)
      .slice(0, LIMITS.maxOverviewRuns)
      .every((r) => this.activity.has(r.id))
  }

  private watchedRuns(): (string | null)[] {
    return [...new Set([...this.watchers].map((w) => w.runId))]
  }

  private async tick(): Promise<void> {
    this.timer = null
    if (this.stopped || !this.hasLease()) return
    await this.pollOnce(this.watchedRuns())
    if (!this.stopped && !this.timer && this.hasLease()) this.timer = setTimeout(() => void this.tick(), this.pollMs)
  }

  /**
   * One poll at a time. A plain poll joins the running one. A `fresh` (forced) poll waits for the
   * running one and then runs once for every forced request queued meanwhile; it is skipped when
   * all of those requests were cancelled before it started.
   */
  private pollOnce(runIds: (string | null)[], fresh = false, signal?: AbortSignal): Promise<void> {
    if (!fresh) return this.polling ?? this.startPoll(runIds, false)
    if (this.queued) {
      for (const id of runIds) this.queued.runIds.add(id)
      this.queued.signals.push(signal)
      return this.queued.promise
    }
    const queued = { runIds: new Set(runIds), signals: [signal], promise: Promise.resolve() }
    this.queued = queued
    queued.promise = (this.polling ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (this.queued === queued) this.queued = null
        // A plain poll may have started meanwhile; a forced one runs after it, never inside it.
        while (this.polling) await this.polling.catch(() => undefined)
        if (this.stopped || queued.signals.every((s) => s?.aborted === true)) return
        await this.startPoll([...queued.runIds], true)
      })
    return queued.promise
  }

  private startPoll(runIds: (string | null)[], fresh: boolean): Promise<void> {
    const run: Promise<void> = this.doPoll(runIds, fresh)
      .catch((err) => this.orca.log(`poll failed: ${message(err)}`))
      .finally(() => {
        if (this.polling === run) this.polling = null
      })
    this.polling = run
    return run
  }

  private async doPoll(runIds: (string | null)[], fresh: boolean): Promise<void> {
    if (this.stopped || !this.hasLease()) return
    try {
      this.runs = parseRunList(await this.query({ kind: 'run-list' }))
      this.runsError = null
    } catch (err) {
      this.runsError = message(err)
    }
    // A pick that no longer exists (deleted run, stale persisted choice) follows the default.
    const wanted = (runIds.length ? runIds : [null]).map((id) => (id && this.runs.some((r) => r.id === id) ? id : null))
    const overview = this.overviewWanted()
    if (wanted.includes(null) || overview) {
      try {
        await this.refreshActivity(fresh, overview)
      } catch (err) {
        this.orca.log(`activity probe failed: ${message(err)}`)
      }
    }
    const targets = new Set<string>()
    for (const id of wanted) {
      const run = this.pick(id)
      if (run) targets.add(run.id)
    }
    if (targets.size === 0) {
      this.publishEmpty()
      return
    }
    if (!this.hasLease()) return
    await Promise.allSettled([...targets].map((id) => this.pollRun(id)))
    this.evictCaches()
    this.notifyWatchers()
  }

  /**
   * Answers every watch whose run now has news for it. Needed when the default run switched to a
   * run whose cached snapshot did not change (publish then has nothing new to announce).
   */
  private notifyWatchers(): void {
    for (const w of [...this.watchers]) {
      const s = this.currentSnapshot(w.runId)
      if (s && isNews(s, w.shown, w.since)) w.resolve(s)
    }
  }

  private recordActivity(runId: string, taskList: unknown): void {
    // An unreadable status replaces an earlier "active": unknown is never treated as active.
    const active = runIsActive(taskList) === true
    setBounded(this.activity, runId, { active, at: Date.now() }, LIMITS.maxRunsInSnapshot + 14)
  }

  /**
   * Finds the newest run with unfinished tasks (task-list only). Every poll walks the shown runs
   * newest first; runs ahead of the first run known to be active are probed (in batches) whenever
   * their activity is unknown or stale, so a newer run that becomes active is found even while an
   * older active run is cached. Runs behind the first active one are never probed. Inactive runs
   * among the newest few are re-probed as often as active ones; older ones less often. `fresh`
   * (Refresh) re-probes everything it walks past. Stops between batches once no one wants data.
   * `overview` (a panel shows every active run): the newest `maxOverviewRuns` runs are all walked
   * and kept as current as active ones; past them the walk stops at the first active run as usual.
   */
  private async refreshActivity(fresh: boolean, overview = false): Promise<void> {
    const runs = visibleRuns(this.runs).slice(0, LIMITS.maxRunsInSnapshot)
    const probed = new Set<string>()
    for (let round = 0; round <= Math.ceil(runs.length / LIMITS.maxActivityProbes); round++) {
      const now = Date.now()
      const batch: RunSummary[] = []
      let activeSeen = false
      for (const [index, r] of runs.entries()) {
        const known = this.activity.get(r.id)
        const covered = overview && index < LIMITS.maxOverviewRuns
        const ttl = known?.active || covered || index < LIMITS.maxActivityProbes ? LIMITS.activityTtlMs : LIMITS.inactiveTtlMs
        const current = known && now - known.at <= ttl && (!fresh || probed.has(r.id))
        // Older runs cannot be the newest active one; an overview still walks all the runs it covers.
        if (!covered && (activeSeen || (current && known.active))) break
        if (current && known.active) activeSeen = true
        if (current || probed.has(r.id)) continue
        batch.push(r)
        if (batch.length >= LIMITS.maxActivityProbes) break
      }
      if (batch.length === 0) return
      if (!this.hasLease()) return
      const results = await Promise.allSettled(batch.map((r) => this.query({ kind: 'task-list', runId: r.id })))
      results.forEach((res, i) => {
        probed.add(batch[i].id)
        if (res.status === 'fulfilled') this.recordActivity(batch[i].id, res.value)
      })
    }
  }

  private activityMap(): Map<string, boolean> {
    return new Map([...this.activity].map(([id, a]) => [id, a.active]))
  }

  private pick(runId: string | null): RunSummary | null {
    return pickRun(this.runs, runId, this.activityMap())
  }

  private async pollRun(runId: string): Promise<void> {
    if (!this.hasLease()) return
    const run = this.runs.find((r) => r.id === runId)
    // Wait for all three, so no query of this round outlives it.
    const [tasks, workersRes, inboxRes] = await Promise.allSettled([
      this.query({ kind: 'task-list', runId }),
      this.query({ kind: 'worker-list', runId }),
      this.query({ kind: 'inbox', runId })
    ])
    const failed = [tasks, workersRes, inboxRes].find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed || tasks.status !== 'fulfilled' || workersRes.status !== 'fulfilled' || inboxRes.status !== 'fulfilled') {
      const prev = this.caches.get(runId)
      this.publish(runId, prev?.raw ?? { runId, objective: run?.objective }, message(failed?.reason))
      return
    }
    const taskList = tasks.value
    const workerList = workersRes.value
    const inbox = inboxRes.value
    this.recordActivity(runId, taskList)

    const workers = unwrap(workerList).workers
    const workerShows: Record<string, unknown> = {}
    const toShow: string[] = []
    const workspaces = new Set<string>()
    const terminals = new Set<string>()
    for (const w of Array.isArray(workers) ? workers : []) {
      const o = (w ?? {}) as Record<string, unknown>
      const id = typeof o.dispatchId === 'string' ? o.dispatchId : ''
      if (typeof o.terminal === 'string') terminals.add(o.terminal)
      if (!isValidId(id)) continue
      const settled = this.settledShows.get(id)
      if (settled) workerShows[id] = settled
      else if (toShow.length < LIMITS.maxWorkerShows) toShow.push(id)
      if (!SETTLED.has(stateOf(o.state)) && typeof o.workspace === 'string') workspaces.add(o.workspace)
    }
    if (!this.hasLease()) return
    const shows = await Promise.allSettled(toShow.map((id) => this.query({ kind: 'worker-show', dispatchId: id })))
    shows.forEach((res, i) => {
      if (res.status !== 'fulfilled') return // worker-show is an enrichment; the list entry still renders
      const id = toShow[i]
      workerShows[id] = res.value
      const r = unwrap(res.value)
      if (typeof r.terminal === 'string') terminals.add(r.terminal)
      if (r.stage === 'settled' || SETTLED.has(stateOf(r.state))) setBounded(this.settledShows, id, stableShow(res.value), LIMITS.maxSettledShows)
    })
    await this.refreshAgents(workspaces, terminals)
    const raw: RawRunData = { runId, objective: run?.objective, taskList, workerList, workerShows, inbox, agents: this.agentsFor(terminals) }
    this.publish(runId, raw, null)
  }

  private async refreshAgents(workspaces: Set<string>, terminals: Set<string>): Promise<void> {
    for (const workspaceId of workspaces) {
      try {
        const { agents } = await this.orca.host.call('agents.list', { workspaceId })
        for (const a of agents) {
          if (a.terminalId && terminals.has(a.terminalId)) this.agents.set(a.terminalId, { state: a.state, at: a.stateStartedAt })
        }
      } catch {
        // The workspace may be on another host or gone; live status is optional.
      }
    }
  }

  // ------------------------------------------------------------ snapshots

  /**
   * The cached snapshot of the run `runId` resolves to, re-stamped when the default run or the run
   * list changed since it was made, so it never carries a stale `defaultRunId`.
   */
  private currentSnapshot(runId: string | null): Snapshot | undefined {
    const run = this.pick(runId)
    const cache = run ? this.caches.get(run.id) : undefined
    if (!run || !cache) return undefined
    this.publish(run.id, cache.raw, cache.error)
    return this.caches.get(run.id)?.snapshot
  }

  private shownRuns(selected: string | null): RunSummary[] {
    const visible = visibleRuns(this.runs).slice(0, LIMITS.maxRunsInSnapshot)
    const extra = this.runs.find((r) => r.id === selected)
    const list = extra && !visible.includes(extra) ? [...visible, extra] : visible
    return list.map((r) => {
      const active = this.activity.get(r.id)?.active
      const summary: RunSummary = { ...r, objective: excerpt(r.objective, 200) ?? '' }
      if (active !== undefined) summary.active = active
      return summary
    })
  }

  private publish(runId: string, raw: RawRunData, error: string | null): void {
    const model = raw.taskList !== undefined || raw.workerList !== undefined ? buildRunModel(raw) : null
    const terminals = new Set<string>()
    for (const n of model?.nodes ?? []) if (n.terminal) terminals.add(n.terminal)
    const full: SnapshotBody = {
      runs: this.shownRuns(runId),
      runId,
      defaultRunId: this.pick(null)?.id ?? null,
      run: model,
      error: error ?? this.runsError,
      warnings: []
    }
    // Round-trip through JSON: answers and posts must be plain JSON (no undefined fields).
    const body = JSON.parse(JSON.stringify(fitSnapshot(full, LIMITS.maxSnapshotBytes))) as SnapshotBody
    const key = JSON.stringify(body)
    const prev = this.caches.get(runId)
    if (prev && prev.snapshotKey === key) {
      prev.raw = raw
      prev.error = error
      prev.terminals = terminals
      return
    }
    const snapshot: Snapshot = { instance: this.instance, version: ++this.version, fetchedAt: Date.now(), ...body }
    setBounded(this.caches, runId, { raw, error, snapshotKey: key, snapshot, terminals }, LIMITS.maxRunCaches + 4)
    this.pruneAgents()
    for (const w of [...this.watchers]) {
      if (this.pick(w.runId)?.id === runId && isNews(snapshot, w.shown, w.since)) w.resolve(snapshot)
    }
    this.schedulePost(runId)
  }

  /** Keeps the caches of watched runs plus the most recent few. */
  private evictCaches(): void {
    const keep = new Set([...this.watchers].map((w) => this.pick(w.runId)?.id).filter((id): id is string => !!id))
    const ids = [...this.caches.keys()]
    for (const id of ids.slice(0, Math.max(0, ids.length - LIMITS.maxRunCaches))) if (!keep.has(id)) this.caches.delete(id)
    this.pruneAgents()
  }

  private pruneAgents(): void {
    const live = new Set<string>()
    for (const c of this.caches.values()) for (const t of c.terminals) live.add(t)
    for (const t of [...this.agents.keys()]) if (!live.has(t)) this.agents.delete(t)
  }

  /** Coalesced, rate-limited posts to the panels watching that run. */
  private schedulePost(runId: string): void {
    this.pendingPosts.add(runId)
    if (this.postTimer || this.stopped) return
    const now = Date.now()
    this.postTimes = this.postTimes.filter((t) => now - t < LIMITS.postWindowMs)
    let delay = Math.max(0, LIMITS.postMinIntervalMs - (now - this.lastPostAt))
    if (this.postTimes.length >= LIMITS.postWindowMax) delay = Math.max(delay, this.postTimes[0] + LIMITS.postWindowMs - now)
    this.postTimer = setTimeout(() => this.flushPosts(), delay)
  }

  private flushPosts(): void {
    this.postTimer = null
    if (this.stopped) return
    const runIds = [...this.pendingPosts]
    this.pendingPosts.clear()
    const now = Date.now()
    for (const runId of runIds) {
      const snapshot = this.caches.get(runId)?.snapshot
      if (!snapshot) continue
      const panels = new Set<string | null>()
      for (const w of this.watchers) if (this.pick(w.runId)?.id === runId) panels.add(w.panelId)
      for (const panel of panels) {
        if (this.postTimes.length >= LIMITS.postWindowMax) {
          this.schedulePost(runId)
          return
        }
        this.orca.panels.post('devloop.changed', snapshot, panel ? { panel } : undefined)
        this.postTimes.push(now)
        this.lastPostAt = now
      }
    }
  }

  private emptySnapshot(): Snapshot {
    const body = fitSnapshot(
      { runs: this.shownRuns(null), runId: null, defaultRunId: null, run: null, error: this.runsError, warnings: [] },
      LIMITS.maxSnapshotBytes
    )
    return { instance: this.instance, version: this.version, fetchedAt: Date.now(), ...(JSON.parse(JSON.stringify(body)) as SnapshotBody) }
  }

  private publishEmpty(): void {
    const snapshot = { ...this.emptySnapshot(), version: ++this.version }
    for (const w of [...this.watchers]) if (snapshot.version > w.since) w.resolve(snapshot)
  }

  private query(q: OrcaQuery): Promise<unknown> {
    return queryRunner(this.exe, q, this.abort.signal)
  }

  stop(): void {
    this.stopped = true
    this.abort.abort()
    for (const t of [this.timer, this.kickTimer, this.postTimer]) if (t) clearTimeout(t)
    this.timer = null
    this.kickTimer = null
    this.postTimer = null
    for (const w of [...this.watchers]) w.resolve(null)
  }
}

/** An error as a short, printable message (CLI errors can quote huge ids or output). */
function message(err: unknown): string {
  let text: string
  try {
    text = err instanceof Error ? err.message : typeof err === 'string' ? err : JSON.stringify(err) ?? 'error'
  } catch {
    text = 'error'
  }
  return excerpt(text, LIMITS.maxErrorChars) ?? 'error'
}

let active: Monitor | null = null

/** The running monitor, for tests that call it with their own abort signals. */
export function monitorForTests(): Monitor | null {
  return active
}

/** Sizes of the worker's long-lived maps (tests check they stay bounded). */
export function statsForTests(): ReturnType<Monitor['stats']> | null {
  return active?.stats() ?? null
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const monitor = new Monitor(orca)
  active = monitor
  await monitor.loadSettings()
  orca.settings.onDidChange(() => void monitor.loadSettings())
  orca.panels.handle('devloop.snapshot', (input, { signal }) =>
    monitor.snapshot(input?.runId, input?.force === true, signal, input?.overview === true)
  )
  orca.panels.handle('devloop.watch', (input, { panel, signal }) =>
    monitor.watch(
      input?.runId,
      Number(input?.since) || 0,
      typeof input?.instance === 'string' ? input.instance : null,
      input?.shown === undefined ? undefined : typeof input.shown === 'string' ? input.shown : null,
      panel?.id ?? null,
      signal,
      input?.overview === true
    )
  )
  orca.panels.handle('devloop.focus', (input) => monitor.focus(input?.terminalId))
  orca.events.on('agent.status.changed', (payload) => monitor.onAgentStatus(payload))
}

export function deactivate(): void {
  active?.stop()
  active = null
}
