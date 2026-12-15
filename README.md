# devloop-monitor

An Orca right-sidebar panel that shows **dev-loop orchestration runs** live: the coordinator,
the coder, every review round, the coder's fixes after each review, and escalations, as a
top-down flow of cards with an event log underneath. Other plugins only show their own
sessions; this one reads `orca orchestration` runs.

## What it shows

- **View**: *All active runs* (default) or *One run*, remembered per workspace.
  - **All active runs**: one card per run that has unfinished tasks, newest first, so the loops
    of several projects can be followed side by side. Each card shows the run objective, its
    overall status badge and review-round count; the flow and the event log fold out underneath
    (open by default when only one run is shown). The worker probes the activity of the newest
    10 runs for this view instead of stopping at the first active one, and every snapshot's run
    list carries `active` for the runs it probed. A run that finishes while shown stays on the
    list, marked *finished*, and is no longer polled; with no active run the newest run is shown.
    Each active run has its own `devloop.watch`; the default run's watch also carries the run
    list (`overview: true`) that decides which runs are shown.
  - **One run**: the run picker and flow described below.
- **Run picker** (one-run view): every orchestration run except legacy ones (the newest 50). By default it
  follows the newest *active* run: one whose `task-list` has a task with a string status that is
  not finished (tasks without a readable status count as unknown, not active). Every poll walks
  the runs newest first and probes, in batches of five, the runs ahead of the first run known to
  be active whose status is unknown or stale, so a newer run that starts is picked up without a
  Refresh; runs behind the active one are not probed. Falls back to the newest run.
  Your pick is remembered per workspace, so panels in different workspaces or windows keep their
  own choice; a pick whose run was deleted falls back to this automatic choice. Several open
  panels share one worker, and each receives only the updates of the run it shows.
  Run ids the CLI allowlist would refuse are not listed.
- **Flow**, one card per step, in order:
  - **Coordinator**: the run objective and the overall status, taken from where the latest step
    left the run (`Coder running`, `1 worker waiting for a person`,
    `Changes requested (2 blocking): waiting for the fix`, `Fix after review 1 failed`,
    `PASS after 2 review rounds`, ...). An old verdict never hides a later failure.
  - **Coder**: agent, dispatch id, state (running / waiting / done / failed, coloured), elapsed
    time, `branch@commit`, test count and changed files from its `worker_done`.
  - **Review rN**: `VERDICT` badge (PASS / CHANGES_REQUESTED), BLOCKING count with the items,
    suggestions.
  - **Fix after review N**: a follow-up dispatch of the coder (`worker-show` `followUpOf`, or
    the coder's `handedOnTo`) drawn in the coder lane, whatever its task title says (a fix
    titled `review 第 1 轮` is still a fix).
  - **Escalations** under the worker they belong to: waiting for permission or stopped, the
    reason, and whether (and how) it was answered. One with no recorded answer stops waiting
    once the worker reported, its dispatch finished, or (for a stop) its agent works again.
- **States**: a `worker_done` with `outcome: failed` and a worker whose process is `lost` or
  `exited` without reporting show as failed; live `worker-list` data always beats a cached
  `worker-show` (so a released terminal loses its focus button).
- **Events**, newest first: `worker_done`s, verdicts, escalations and approval answers.
- The terminal button on a card focuses that worker's terminal (`terminal.focus`) while it
  still exists (not for released terminals).

A review's verdict is its last unquoted `VERDICT:` line; BLOCKING and SUGGESTIONS come from the
same trailer. Markdown is tolerated: bold or code around a field name, around a whole trailer
line, or around a value (`**none**`, `__none__` are empty), while names such as `__init__.py:12`
keep their underscores. Round attribution uses follow-up relations and creation order first and the task title
prefixes (`coder:`, `review rN:`) as hints; a `VERDICT:` trailer also marks a review. Shapes
it does not recognise degrade to a plain card with the raw title and state; the parser never
throws.

## How it works

- `src/worker.ts` (Node worker) runs the read-only queries below, builds the model with
  `src/model.ts` (a pure parser, no Orca or Node APIs) and answers the panel.
- The panel keeps a `devloop.watch` long poll pending while it is open. That pending request is
  the lease: the worker polls every *Poll interval* seconds (default 3) only while one is held,
  and stops a few seconds after the last panel closes, so an idle worker can be stopped by Orca.
  A failed watch is retried with backoff while the panel is open. Every snapshot names the worker
  instance that made it; versions are compared only within one instance, so after a worker
  restart the panel resyncs instead of waiting for the old version number. The watch's `since`
  is the newest version the panel heard, shown or not, so it is never answered with the same
  snapshot in a loop. The watch also says which run the panel shows: a snapshot of another run
  (the default switched) is always delivered, even when its version is older. Each change is
  pushed as a
  `devloop.changed` post to the panels watching that run only, coalesced (at most one every
  250 ms, 150 per 10 s) and trimmed to 200 KiB of UTF-8 to stay inside Orca's post limits
  (errors are cut to 500 characters; every fallback is re-measured).
- **Refresh** re-runs the queries right away (`devloop.snapshot` with `force`) and restarts the
  live updates. Presses that arrive while a refresh waits share it, and a queued refresh whose
  requests were all cancelled (panel closed) does not run.
- A cached snapshot is re-stamped with the current default run before it is answered.
- Each poll round waits for all of its queries before the next can start; an agent event only
  triggers an early poll while a panel holds the lease. Before every batch of CLI queries
  (activity probes, a run's lists, worker-shows) the worker checks that a panel still wants data:
  closing the last panel cancels its watch and requests, and the poll stops at the next step.
  The grace period after an answered watch ends as soon as the panel re-subscribes, so closing
  the panel right after that also stops polling at once. A watch from an older panel build that
  does not say which run it shows is answered by version only.
- `agent.status.changed` events update a worker's live state (for example `blocked` → waiting)
  at once, without waiting for the next poll; `agents.list` seeds it for unsettled workers.
- Settled `worker-show` answers are cached (only fields that never change after settling, at
  most 500); unsettled ones are re-read each poll. Run caches and live agent states are bounded
  too, and finished queries drop their abort listener.

### Read-only allowlist

`src/allowlist.ts` is the only place command lines are built, and `src/orcaCli.ts` the only
place a process is started (`execFile`, no shell, argument arrays, 10 s timeout, 4 MiB output
cap). Run and dispatch ids must match `^[A-Za-z0-9][A-Za-z0-9_-]*$` (at most 128 characters),
and the final argv is checked again against these exact shapes:

```
orchestration run-list    --environment local --json
orchestration task-list   --environment local --run <runId> --json
orchestration worker-list --environment local --run <runId> --json
orchestration worker-show --dispatch <dispatchId> --json
orchestration inbox       --terminal run:<runId> --limit 100 --full --json
```

Nothing else is ever run: no `check` (it would consume the coordinator's mail), `send`,
`reply`, `deny`, `worker-*` mutations, `task-update` or `reset`.

## Capabilities and why

| Capability        | Why                                                                       |
| ----------------- | ------------------------------------------------------------------------- |
| `agent:read`      | `agents.list` and the `agent.status.changed` event for live worker state   |
| `workspace:write` | only for `terminal.focus` when a card's terminal button is pressed         |
| `settings:own`    | the two settings below                                                    |

It asks for no `workspace:read` (unused), `agent:launch`, `terminal:send`, `terminal:read`,
`workspace:create` or storage.
The execution profile is `trusted-worker` because the worker runs the Orca CLI.

## Settings

- **Orca CLI executable** (`orcaPath`): empty uses `$ORCA_CLI_COMMAND`, else
  `~/.config/orca/linux-orca-cli-shim/orca` in the current user's home (on Linux never the bare `orca`, which is the GNOME
  screen reader).
- **Poll interval (seconds)** (`pollSeconds`): 1 to 60, default 3.

## Develop

`ORCA` below is the Orca CLI (`$ORCA_CLI_COMMAND`).

```sh
ORCA plugin validate . --json
ORCA plugin dev load . --json          # prints the approval it needs; re-run with --approve <fp>
ORCA plugin dev watch . --check --json # reload on save
ORCA plugin dev request . devloop.snapshot --data '{}' --json
ORCA plugin test . --json              # node:test + orca/testing, on the fixtures in test/fixtures
ORCA plugin check . --json             # renders the panel scenarios in src/panel.check.ts
ORCA plugin shot local.devloop-monitor --panel devloop-monitor --json
ORCA plugin dev unload . --json
```

`test/fixtures/` holds the CLI output of one complete run: two review rounds, the first
CHANGES_REQUESTED with two BLOCKING items, the second PASS, plus an answered approval
escalation. The JSON shapes, ids and ordering are real; the text is synthetic. `test/fixtures.ts` derives in-progress and waiting variants from it. Tests and
check never run the Orca CLI.

## License

MIT, see [LICENSE](LICENSE).
