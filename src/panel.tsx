// Dev-loop Monitor panel. Two views:
// - "All active runs" (default): one collapsible card per active run, so several projects' loops
//   can be followed at once; each run has its own `devloop.watch`.
// - "One run": run picker, a top-down flow of node cards (coordinator, coder, review rounds,
//   fixes, escalations) and an event log.
// All data comes from the worker (src/worker.ts), which polls the read-only orchestration queries
// while this panel holds a `devloop.watch`.
import {
  atom,
  Badge,
  Box,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Skeleton,
  Stack,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type { DisplayState, FlowNode, LogEvent, RunModel, Snapshot } from './model.ts'
import './protocol.ts'

/** Latest snapshot from the worker; null until it answers. */
const snapshot = atom<Snapshot | null>(null)
/** Run the person picked, remembered per workspace (each window/workspace keeps its own); null follows the newest active run. */
const pickedRun = atom<string | null>('pickedRun', null, { persist: 'workspace' })
export type ViewMode = 'all' | 'single'
/** "All active runs" or "One run", remembered per workspace. */
const viewMode = atom<ViewMode>('viewMode', 'all', { persist: 'workspace' })
/** All-runs view: the latest snapshot of each run shown, by run id. */
const runSnaps = atom<Record<string, Snapshot>>({})
/** All-runs view: the runs shown, newest first (active ones, plus ones that finished while shown). */
const shownIds = atom<string[]>([])
/** Last focus attempt that failed, shown under the flow. */
const focusNote = atom<string | null>(null)
const loadError = atom<string | null>(null)
/** Live updates interrupted: shown while the watch retries. */
const watchNote = atom<string | null>(null)

/** Retry timing of the watch loop (tests shorten it). */
export const RETRY = { baseMs: 1_000, maxMs: 30_000, idleMs: 1_000 }

let panelSignal: AbortSignal | null = null

/** The run this panel shows: the picked one while it exists, else the worker's default. */
export function wantedRun(next: Snapshot, picked: string | null): string | null {
  if (picked && next.runs.some((r) => r.id === picked)) return picked
  return next.defaultRunId !== undefined ? next.defaultRunId : next.runId
}

/**
 * The newest version heard from the current worker instance, whether shown or not. It is the
 * watch's `since`: a snapshot this panel does not show is never asked for again (no spinning),
 * and a restarted worker (new instance) starts the count over.
 */
let seen: { instance: string | null; version: number } = { instance: null, version: 0 }

function note(next: Snapshot): void {
  if (next.instance !== seen.instance) seen = { instance: next.instance, version: next.version }
  else seen = { instance: seen.instance, version: Math.max(seen.version, next.version) }
}

const isOverview = (): boolean => read(viewMode) !== 'single'

/** Whether `next` must not replace `prev` (same run, same worker instance, older version). */
const older = (prev: Snapshot | undefined | null, next: Snapshot): boolean =>
  !!prev && prev.runId === next.runId && prev.instance === next.instance && next.version < prev.version

/** Shows `next` when it is this panel's run and not older than what it shows. */
function accept(next: Snapshot | null): boolean {
  if (!next) return false
  note(next)
  if (isOverview()) return acceptOverview(next)
  // Posts and answers for a run another panel picked are not ours.
  if (next.runId !== wantedRun(next, read(pickedRun))) return false
  // Versions only compare within one worker instance; a restarted worker's v1 replaces our v6.
  if (older(read(snapshot), next)) return false
  set(snapshot, next)
  return true
}

// ------------------------------------------------------------------ all-runs view

/** Newest version heard per run (all-runs view): each run's watch asks from its own version. */
const runSeen = new Map<string, { instance: string; version: number }>()

/**
 * All-runs view: stores `next` under its run. The default run's snapshot is also the roster (run
 * list with activity, errors); it decides which runs are shown and watched.
 */
function acceptOverview(next: Snapshot): boolean {
  if (next.runId) {
    const heard = runSeen.get(next.runId)
    if (!heard || heard.instance !== next.instance || next.version > heard.version) {
      runSeen.set(next.runId, { instance: next.instance, version: next.version })
    }
  }
  const isRoster = next.runId === (next.defaultRunId !== undefined ? next.defaultRunId : next.runId)
  let shown = false
  if (isRoster && !older(read(snapshot), next)) {
    set(snapshot, next)
    shown = true
  }
  if (next.runId && next.run) {
    const id = next.runId
    const prev = read(runSnaps)[id]
    if (!older(prev, next)) {
      set(runSnaps, { ...read(runSnaps), [id]: next })
      shown = true
    }
  }
  if (isRoster && shown) reconcile(read(snapshot)!)
  return shown
}

/**
 * The runs to show: every run the worker reports active, plus runs shown before that still exist
 * (they finished while this panel was open, so their result stays visible). With none active, the
 * default (newest) run. Starts a watch for each active run the roster watch does not cover and
 * stops the watches of runs no longer active.
 */
export function overviewRuns(roster: Snapshot, previous: readonly string[]): string[] {
  const exists = new Set(roster.runs.map((r) => r.id))
  const keep = new Set(previous.filter((id) => exists.has(id)))
  for (const r of roster.runs) if (r.active === true) keep.add(r.id)
  if (keep.size === 0 && roster.runId) keep.add(roster.runId)
  return roster.runs.map((r) => r.id).filter((id) => keep.has(id))
}

const runLoops = new Map<string, AbortController>()

function reconcile(roster: Snapshot): void {
  const ids = overviewRuns(roster, read(shownIds))
  if (ids.join(',') !== read(shownIds).join(',')) set(shownIds, ids)
  const active = new Set(roster.runs.filter((r) => r.active === true).map((r) => r.id))
  for (const [id, c] of [...runLoops]) {
    if (!active.has(id) || id === roster.runId) {
      c.abort()
      runLoops.delete(id)
    }
  }
  if (panelSignal?.aborted || !isOverview()) return
  for (const id of active) {
    if (id === roster.runId || runLoops.has(id)) continue
    const controller = new AbortController()
    runLoops.set(id, controller)
    void runLoop(id, controller)
  }
}

function stopRunLoops(): void {
  for (const c of runLoops.values()) c.abort()
  runLoops.clear()
}

/** Watches one run of the all-runs view until its watch is stopped or the panel closes. */
async function runLoop(runId: string, controller: AbortController): Promise<void> {
  const current = (): boolean => runLoops.get(runId) === controller && !controller.signal.aborted && !panelSignal?.aborted
  if (!read(runSnaps)[runId]) await load(runId, false, controller.signal)
  await longPoll(
    () => {
      const heard = runSeen.get(runId)
      return {
        runId,
        since: heard?.version ?? 0,
        instance: heard?.instance ?? null,
        shown: read(runSnaps)[runId]?.runId ?? null
      }
    },
    current,
    controller.signal
  )
}

async function load(runId: string | null, force = false, signal?: AbortSignal): Promise<void> {
  try {
    const input = isOverview() ? { runId, force, overview: true } : { runId, force }
    const answer = await plugin.request('devloop.snapshot', input, { signal: signal ?? panelSignal ?? undefined })
    set(loadError, null)
    accept(answer)
  } catch (err) {
    if (panelSignal?.aborted || signal?.aborted) return
    set(loadError, (err as { message?: string }).message ?? String(err))
  }
}

const canPause = (): boolean => typeof setTimeout === 'function'

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!canPause() || ms <= 0 || signal?.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

let watchGeneration = 0
let watchAbort: AbortController | null = null

type WatchInput = { runId: string | null; since: number; instance: string | null; shown: string | null }

/**
 * The main watch: the picked run (one-run view) or the roster (all-runs view: the default run,
 * with the activity of the newest runs). Replaces the running one (run picked, Refresh, view
 * switched).
 */
async function watchLoop(): Promise<void> {
  const generation = ++watchGeneration
  watchAbort?.abort()
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  watchAbort = controller
  const signal = controller?.signal ?? panelSignal ?? undefined
  const current = (): boolean => generation === watchGeneration && !panelSignal?.aborted && !controller?.signal.aborted
  await longPoll(
    () => ({
      runId: isOverview() ? null : read(pickedRun),
      since: seen.version,
      instance: seen.instance,
      shown: read(snapshot)?.runId ?? null
    }),
    current,
    signal
  )
}

/**
 * Long poll: keeps the worker polling while this panel is open, and delivers changes. A failure
 * (worker restarting, timeout) is retried with backoff while `current()` holds (the panel is open
 * and no newer loop replaced this one).
 */
async function longPoll(input: () => WatchInput, current: () => boolean, signal: AbortSignal | undefined): Promise<void> {
  let failures = 0
  while (current()) {
    try {
      const body = isOverview() ? { ...input(), overview: true } : input()
      const answer = await plugin.request('devloop.watch', body, { signal, timeoutMs: 60_000 })
      if (!current()) return
      failures = 0
      set(watchNote, null)
      const shown = accept(answer.snapshot)
      if (answer.snapshot && !shown) {
        // Not ours (another run): `since` already moved past it; never re-ask in a tight loop.
        await pause(RETRY.idleMs, signal)
      } else if (!answer.snapshot && !answer.again) {
        // The worker is stopping; ask again shortly, which starts it again.
        if (!canPause()) return
        await pause(RETRY.idleMs, signal)
      }
    } catch (err) {
      if (!current()) return
      failures++
      const code = (err as { code?: string }).code ?? 'error'
      if (!canPause() && failures > 5) {
        set(watchNote, `Live updates stopped (${code}). Press Refresh.`)
        return
      }
      set(watchNote, `Live updates interrupted (${code}); retrying…`)
      await pause(Math.min(RETRY.maxMs, RETRY.baseMs * 2 ** (failures - 1)), signal)
    }
  }
}

/** Refresh: re-query the CLI now and restart the live updates. */
async function refresh(): Promise<void> {
  if (isOverview()) {
    stopRunLoops()
    await Promise.all([load(null, true), ...read(shownIds).map((id) => load(id, true))])
    const roster = read(snapshot)
    if (roster) reconcile(roster)
  } else {
    await load(read(pickedRun), true)
  }
  void watchLoop()
}

/** Switches between the all-runs and the one-run view. */
async function setView(mode: ViewMode): Promise<void> {
  if (mode === read(viewMode)) return
  set(viewMode, mode)
  stopRunLoops()
  set(snapshot, null)
  set(runSnaps, {})
  set(shownIds, [])
  runSeen.clear()
  seen = { instance: null, version: 0 }
  await load(mode === 'single' ? read(pickedRun) : null)
  void watchLoop()
}

async function pickRun(runId: string): Promise<void> {
  set(pickedRun, runId)
  await load(runId)
  // Re-issue the lease for the new run so the worker polls it from now on.
  void watchLoop()
}

async function focusNode(node: FlowNode): Promise<void> {
  if (!node.terminal) return
  const result = await plugin.request('devloop.focus', { terminalId: node.terminal })
  set(focusNote, result.focused ? null : `Terminal of ${node.label} is not available (${result.error ?? 'gone'}).`)
}

export function setup(ctx: PanelContext): void {
  panelSignal = ctx.signal
  seen = { instance: null, version: 0 }
  runSeen.clear()
  stopRunLoops()
  set(runSnaps, {})
  set(shownIds, [])
  ctx.signal.addEventListener(
    'abort',
    () => {
      watchAbort?.abort()
      stopRunLoops()
    },
    { once: true }
  )
  ctx.subscriptions.push(plugin.on('devloop.changed', (payload) => accept(payload)))
  void load(isOverview() ? null : read(pickedRun)).then(() => watchLoop())
}

// ------------------------------------------------------------------ presentation

const STATE_TONE: Record<DisplayState, Tone> = {
  running: 'accent',
  waiting: 'warning',
  done: 'success',
  failed: 'danger',
  pending: 'neutral',
  unknown: 'neutral'
}

const STATE_TEXT: Record<DisplayState, string> = {
  running: 'running',
  waiting: 'waiting',
  done: 'done',
  failed: 'failed',
  pending: 'pending',
  unknown: 'unknown'
}

function verdictTone(verdict: string): Tone {
  if (verdict === 'PASS') return 'success'
  if (verdict === 'CHANGES_REQUESTED') return 'warning'
  return 'neutral'
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function shortRun(objective: string, id: string): string {
  const text = objective || id
  return text.length > 70 ? `${text.slice(0, 69)}…` : text
}

function Elapsed({ node }: { node: FlowNode }) {
  if ((node.state === 'running' || node.state === 'waiting') && node.startedAt) {
    return <RelativeTime at={node.startedAt} format="duration" muted />
  }
  if (node.doneAt && node.startedAt) {
    return (
      <Text muted size="xs">
        {duration(node.doneAt - node.startedAt)}
      </Text>
    )
  }
  if (node.doneAt) return <RelativeTime at={node.doneAt} format="short" muted />
  return null
}

function NodeHeader({ node }: { node: FlowNode }) {
  return (
    <Row justify="between" align="center">
      <Row gap="xs" align="center" wrap>
        <Text weight="semibold">{node.label}</Text>
        <Badge tone={STATE_TONE[node.state]}>
          {node.escalation ? (node.escalation.open ? 'open' : 'answered') : STATE_TEXT[node.state]}
        </Badge>
        {node.verdict ? <Badge tone={verdictTone(node.verdict)}>{node.verdict}</Badge> : null}
        {node.blocking && node.blocking.length > 0 ? (
          <Badge tone="danger">{`${node.blocking.length} blocking`}</Badge>
        ) : null}
      </Row>
      <Row gap="xs" align="center">
        <Elapsed node={node} />
        {node.canFocus ? (
          <IconButton
            icon="terminal"
            label={`Focus ${node.label} terminal`}
            tooltip="Focus this worker's terminal"
            size="xs"
            variant="ghost"
            onPress={() => focusNode(node)}
          />
        ) : null}
      </Row>
    </Row>
  )
}

function NodeCard({ node, latestReview }: { node: FlowNode; latestReview: boolean }) {
  const indent = node.kind === 'escalation'
  return (
    <Box direction="row" gap="xs">
      {indent ? <Box width={14} /> : null}
      <Box
        direction="column"
        gap="xs"
        padding="sm"
        radius="md"
        grow
        border={node.state === 'pending' || node.state === 'unknown' ? true : STATE_TONE[node.state]}
        background="card"
      >
        <NodeHeader node={node} />
        <Text size="sm" truncate>
          {node.title}
        </Text>
        {node.agent || node.dispatchId ? (
          <Row gap="xs" wrap>
            {node.agent ? (
              <Text muted size="xs">
                {node.agent}
              </Text>
            ) : null}
            {node.dispatchId ? <Code>{node.dispatchId}</Code> : null}
          </Row>
        ) : null}
        {node.branch || node.commit ? (
          <Text size="xs">
            <Code>{[node.branch, node.commit].filter(Boolean).join('@')}</Code>
          </Text>
        ) : null}
        {node.tests || node.files ? (
          <Text muted size="xs">
            {[node.tests, node.files ? `${node.files.length} files` : null].filter(Boolean).join(' · ')}
          </Text>
        ) : null}
        {node.escalation ? (
          <Stack gap="xs">
            <Text size="xs" tone={node.escalation.open ? 'danger' : undefined}>
              {node.escalation.reason}
            </Text>
            {node.escalation.answer ? (
              <Text muted size="xs">
                {`↳ ${node.escalation.answer}`}
              </Text>
            ) : null}
          </Stack>
        ) : null}
        {node.blocking && node.blocking.length > 0 ? (
          <Collapsible title={`Blocking (${node.blocking.length})`} defaultOpen={node.state !== 'done' || latestReview}>
            <Stack gap="xs">
              {node.blocking.map((item, i) => (
                <Text key={`b${i}`} size="xs">
                  {`${i + 1}. ${item}`}
                </Text>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
        {node.suggestions && node.suggestions.length > 0 ? (
          <Collapsible title={`Suggestions (${node.suggestions.length})`}>
            <Stack gap="xs">
              {node.suggestions.map((item, i) => (
                <Text key={`s${i}`} muted size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
        {node.kind === 'coordinator' ? (
          <Text muted size="xs">
            {node.rawState}
          </Text>
        ) : node.state === 'unknown' || node.state === 'pending' || node.state === 'failed' ? (
          <Text muted size="xs">
            {node.rawState}
          </Text>
        ) : null}
      </Box>
    </Box>
  )
}

function Connector({ to }: { to: FlowNode }) {
  return (
    <Box paddingX="md">
      <Text muted size="xs">
        {to.kind === 'escalation' ? '╰─▸' : '│'}
      </Text>
    </Box>
  )
}

function Flow({ run }: { run: RunModel }) {
  const reviews = run.nodes.filter((n) => n.kind === 'review')
  const latestReviewKey = reviews.length ? reviews[reviews.length - 1].key : null
  return (
    <Stack gap="none">
      {run.nodes.map((node, i) => (
        <Stack key={node.key} gap="none">
          {i > 0 ? <Connector to={node} /> : null}
          <NodeCard node={node} latestReview={node.key === latestReviewKey} />
        </Stack>
      ))}
    </Stack>
  )
}

function EventRow({ event }: { event: LogEvent }) {
  return (
    <Stack gap="none">
      <Row gap="xs" align="center">
        {event.at ? <RelativeTime at={event.at} format="short" muted /> : null}
        <Text size="xs" tone={event.tone === 'neutral' ? undefined : event.tone} weight="medium" truncate>
          {event.title}
        </Text>
      </Row>
      {event.detail ? (
        <Text muted size="xs" truncate>
          {event.detail}
        </Text>
      ) : null}
    </Stack>
  )
}

function EventLog({ events }: { events: LogEvent[] }) {
  return (
    <Collapsible title={`Events (${events.length})`} defaultOpen>
      {events.length === 0 ? (
        <Text muted size="xs">
          No messages yet.
        </Text>
      ) : (
        <Stack gap="sm">
          {events.slice(0, 40).map((e) => (
            <EventRow key={e.key} event={e} />
          ))}
        </Stack>
      )}
    </Collapsible>
  )
}

const VIEW_OPTIONS = [
  { value: 'all', label: 'All active runs' },
  { value: 'single', label: 'One run' }
]

function ViewPicker() {
  return (
    <Select
      label="View"
      labelHidden
      value={read(viewMode)}
      options={VIEW_OPTIONS}
      onChange={(value) => setView(value === 'single' ? 'single' : 'all')}
    />
  )
}

/** One run of the all-runs view: a status line, and its flow and events folded underneath. */
function RunCard({ snap, open }: { snap: Snapshot; open: boolean }) {
  const run = snap.run
  if (!run) return null
  const summary = snap.runs.find((r) => r.id === run.id)
  const finished = summary?.active === false
  return (
    <Box
      direction="column"
      gap="xs"
      padding="sm"
      radius="md"
      border={run.status === 'pending' || run.status === 'unknown' ? true : STATE_TONE[run.status]}
      background="card"
    >
      <Text weight="semibold" size="sm" truncate>
        {shortRun(run.objective, run.id)}
      </Text>
      <Row gap="xs" align="center" wrap>
        <Badge tone={STATE_TONE[run.status]}>{run.statusText}</Badge>
        <Text muted size="xs">
          {`${run.rounds} review round${run.rounds === 1 ? '' : 's'}${finished ? ' · finished' : ''}`}
        </Text>
      </Row>
      {snap.error ? (
        <Text tone="danger" size="xs">
          {snap.error}
        </Text>
      ) : null}
      <Collapsible title={`Flow (${run.nodes.length} steps)`} description={run.id} defaultOpen={open}>
        <Stack gap="md">
          <Flow run={run} />
          <EventLog events={run.events} />
        </Stack>
      </Collapsible>
    </Box>
  )
}

function Overview({ roster }: { roster: Snapshot }) {
  const snaps = read(runSnaps)
  const ids = read(shownIds).filter((id) => snaps[id]?.run)
  const active = roster.runs.filter((r) => r.active === true).length
  const probed = roster.runs.some((r) => r.active !== undefined)
  const note = read(focusNote)
  if (ids.length === 0) {
    return roster.error ? null : (
      <EmptyState
        icon="activity"
        title="No dev-loop runs"
        description="Runs created with `orca orchestration run-create` appear here."
      />
    )
  }
  return (
    <Stack gap="sm">
      {probed ? (
        <Text muted size="xs">
          {active === 0 ? 'No active run; showing the newest.' : `${active} active run${active === 1 ? '' : 's'}`}
        </Text>
      ) : null}
      {ids.map((id) => (
        <RunCard key={id} snap={snaps[id]} open={ids.length === 1} />
      ))}
      {note ? (
        <Text tone="warning" size="xs">
          {note}
        </Text>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  const error = read(loadError)
  const note = read(focusNote)
  const live = read(watchNote)
  const overview = isOverview()
  if (!snap) {
    return (
      <Stack gap="md">
        <Heading>Dev-loop</Heading>
        <ViewPicker />
        {error ? (
          <Callout tone="danger" title="Worker unavailable">
            {error}
          </Callout>
        ) : (
          <Skeleton lines={4} label="Loading runs" />
        )}
      </Stack>
    )
  }
  const run = snap.run
  const options = snap.runs.map((r) => ({ value: r.id, label: shortRun(r.objective, r.id) }))
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Dev-loop</Heading>
        <Row gap="xs" align="center">
          {run && !overview ? <Badge tone={STATE_TONE[run.status]}>{run.statusText}</Badge> : null}
          <IconButton icon="refresh" label="Refresh" size="xs" variant="ghost" onPress={refresh} />
        </Row>
      </Row>
      <ViewPicker />
      {!overview && options.length > 0 ? (
        <Select
          label="Run"
          labelHidden
          value={snap.runId ?? undefined}
          options={options}
          onChange={(value) => pickRun(value)}
        />
      ) : null}
      {live ? (
        <Text tone="warning" size="xs">
          {live}
        </Text>
      ) : null}
      {snap.warnings.map((w, i) => (
        <Text key={`w${i}`} muted size="xs">
          {w}
        </Text>
      ))}
      {snap.error ? (
        <Callout tone="danger" title="Orca query failed">
          {snap.error}
        </Callout>
      ) : null}
      {error ? (
        <Callout tone="warning" title="Worker request failed">
          {error}
        </Callout>
      ) : null}
      {overview ? (
        <Overview roster={snap} />
      ) : run ? (
        <Stack gap="md">
          <Row gap="xs" align="center">
            <Code>{run.id}</Code>
            <Text muted size="xs">
              {`${run.rounds} review round${run.rounds === 1 ? '' : 's'}`}
            </Text>
          </Row>
          <Flow run={run} />
          {note ? (
            <Text tone="warning" size="xs">
              {note}
            </Text>
          ) : null}
          <EventLog events={run.events} />
        </Stack>
      ) : snap.error ? null : (
        <EmptyState
          icon="activity"
          title="No dev-loop runs"
          description="Runs created with `orca orchestration run-create` appear here."
        />
      )}
    </Stack>
  )
}
