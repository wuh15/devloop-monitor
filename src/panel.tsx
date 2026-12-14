// Dev-loop Monitor panel: run picker, a top-down flow of node cards (coordinator, coder, review
// rounds, fixes, escalations) and an event log. All data comes from the worker (src/worker.ts),
// which polls the read-only orchestration queries while this panel holds a `devloop.watch`.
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

/** Shows `next` when it is this panel's run and not older than what it shows. */
function accept(next: Snapshot | null): boolean {
  if (!next) return false
  note(next)
  // Posts and answers for a run another panel picked are not ours.
  if (next.runId !== wantedRun(next, read(pickedRun))) return false
  const prev = read(snapshot)
  // Versions only compare within one worker instance; a restarted worker's v1 replaces our v6.
  if (prev && prev.runId === next.runId && prev.instance === next.instance && next.version < prev.version) return false
  set(snapshot, next)
  return true
}

async function load(runId: string | null, force = false): Promise<void> {
  try {
    const answer = await plugin.request('devloop.snapshot', { runId, force }, { signal: panelSignal ?? undefined })
    set(loadError, null)
    accept(answer)
  } catch (err) {
    if (panelSignal?.aborted) return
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

/**
 * Long poll: keeps the worker polling while this panel is open, and delivers changes. A failure
 * (worker restarting, timeout) is retried with backoff until the panel closes or a newer loop
 * (run picked, Refresh) replaces this one.
 */
async function watchLoop(): Promise<void> {
  const generation = ++watchGeneration
  watchAbort?.abort()
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  watchAbort = controller
  const signal = controller?.signal ?? panelSignal ?? undefined
  const current = (): boolean => generation === watchGeneration && !panelSignal?.aborted && !controller?.signal.aborted
  let failures = 0
  while (current()) {
    try {
      const answer = await plugin.request(
        'devloop.watch',
        { runId: read(pickedRun), since: seen.version, instance: seen.instance, shown: read(snapshot)?.runId ?? null },
        { signal, timeoutMs: 60_000 }
      )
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
  await load(read(pickedRun), true)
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
  ctx.signal.addEventListener('abort', () => watchAbort?.abort(), { once: true })
  ctx.subscriptions.push(plugin.on('devloop.changed', (payload) => accept(payload)))
  void load(read(pickedRun)).then(() => watchLoop())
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

export default function Panel() {
  const snap = read(snapshot)
  const error = read(loadError)
  const note = read(focusNote)
  const live = read(watchNote)
  if (!snap) {
    return (
      <Stack gap="md">
        <Heading>Dev-loop</Heading>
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
          {run ? <Badge tone={STATE_TONE[run.status]}>{run.statusText}</Badge> : null}
          <IconButton icon="refresh" label="Refresh" size="xs" variant="ghost" onPress={refresh} />
        </Row>
      </Row>
      {options.length > 0 ? (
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
      {run ? (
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
