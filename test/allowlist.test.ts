// The CLI allowlist: only the five read-only queries, ids validated, no shell.
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { AllowlistError, assertAllowedArgv, buildArgs, isValidId, type OrcaQuery } from '../src/allowlist.ts'
import { defaultOrcaPath, resolveOrcaPath, runOrcaQuery, type ExecFileLike } from '../src/orcaCli.ts'

test('builds exactly the allowlisted argv', () => {
  assert.deepEqual(buildArgs({ kind: 'run-list' }), ['orchestration', 'run-list', '--environment', 'local', '--json'])
  assert.deepEqual(buildArgs({ kind: 'task-list', runId: 'run_1' }), ['orchestration', 'task-list', '--environment', 'local', '--run', 'run_1', '--json'])
  assert.deepEqual(buildArgs({ kind: 'worker-list', runId: 'run_1' }), ['orchestration', 'worker-list', '--environment', 'local', '--run', 'run_1', '--json'])
  assert.deepEqual(buildArgs({ kind: 'worker-show', dispatchId: 'ctx_a-1' }), ['orchestration', 'worker-show', '--dispatch', 'ctx_a-1', '--json'])
  assert.deepEqual(buildArgs({ kind: 'inbox', runId: 'run_1' }), ['orchestration', 'inbox', '--terminal', 'run:run_1', '--limit', '100', '--full', '--json'])
  for (const q of [
    { kind: 'run-list' },
    { kind: 'task-list', runId: 'r' },
    { kind: 'worker-list', runId: 'r' },
    { kind: 'worker-show', dispatchId: 'd' },
    { kind: 'inbox', runId: 'r' }
  ] as OrcaQuery[]) {
    assert.doesNotThrow(() => assertAllowedArgv(buildArgs(q)))
  }
})

test('rejects queries that are not allowlisted', () => {
  for (const kind of ['check', 'send', 'reply', 'deny', 'worker-start', 'worker-stop', 'task-update', 'reset', 'run-create', '', undefined]) {
    assert.throws(() => buildArgs({ kind } as unknown as OrcaQuery), AllowlistError, String(kind))
  }
})

test('rejects bad run and dispatch ids', () => {
  for (const id of ['', 'a b', 'run;rm -rf /', '$(id)', '../x', 'run:1', '--json', 'x'.repeat(129), 7, null, undefined]) {
    assert.equal(isValidId(id), false, String(id))
    assert.throws(() => buildArgs({ kind: 'task-list', runId: id } as unknown as OrcaQuery), AllowlistError)
    assert.throws(() => buildArgs({ kind: 'worker-show', dispatchId: id } as unknown as OrcaQuery), AllowlistError)
    assert.throws(() => buildArgs({ kind: 'inbox', runId: id } as unknown as OrcaQuery), AllowlistError)
  }
})

test('the argv gate refuses mutating or altered commands', () => {
  const refused = [
    ['orchestration', 'check', '--terminal', 'term_1'],
    ['orchestration', 'send', '--from', 'x', '--type', 'worker_done'],
    ['orchestration', 'reply', '--id', 'm', '--body', 'b'],
    ['orchestration', 'deny', '--dispatch', 'd', '--prompt', 'p'],
    ['orchestration', 'run-list', '--environment', 'local', '--json', '--extra'],
    ['orchestration', 'inbox', '--terminal', 'term_1', '--limit', '100', '--full', '--json'],
    ['orchestration', 'inbox', '--terminal', 'run:r', '--limit', '100', '--full', '--json', '--mark-read'],
    ['orchestration', 'task-list', '--environment', 'local', '--run', 'r x', '--json'],
    ['terminal', 'send', '--text', 'hi'],
    []
  ]
  for (const argv of refused) assert.throws(() => assertAllowedArgv(argv), AllowlistError, argv.join(' '))
})

test('runOrcaQuery uses execFile without a shell, with timeout and output cap', async () => {
  const calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = []
  const exec: ExecFileLike = (file, args, options, cb) => {
    calls.push({ file, args, options: options as unknown as Record<string, unknown> })
    cb(null, '{"ok":true,"result":{"runs":[]}}', '')
    return {}
  }
  const out = await runOrcaQuery('/bin/orca', { kind: 'run-list' }, { exec })
  assert.deepEqual(out, { ok: true, result: { runs: [] } })
  assert.equal(calls[0].file, '/bin/orca')
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.timeout, 10_000)
  assert.ok((calls[0].options.maxBuffer as number) <= 8 * 1024 * 1024)

  await assert.rejects(runOrcaQuery('/bin/orca', { kind: 'check' } as unknown as OrcaQuery, { exec }), AllowlistError)
  assert.equal(calls.length, 1, 'a refused query never reaches execFile')

  const failing: ExecFileLike = (_f, _a, _o, cb) => {
    cb(null, '{"ok":false,"error":{"message":"no such run"}}', '')
    return {}
  }
  await assert.rejects(runOrcaQuery('/bin/orca', { kind: 'task-list', runId: 'r' }, { exec: failing }), /no such run/)
  const garbage: ExecFileLike = (_f, _a, _o, cb) => {
    cb(null, 'not json', '')
    return {}
  }
  await assert.rejects(runOrcaQuery('/bin/orca', { kind: 'run-list' }, { exec: garbage }), /not JSON/)
})

test('executable: setting, then $ORCA_CLI_COMMAND, then the Linux shim', () => {
  assert.equal(resolveOrcaPath(' /opt/orca ', { ORCA_CLI_COMMAND: '/env/orca' }), '/opt/orca')
  assert.equal(resolveOrcaPath('', { ORCA_CLI_COMMAND: '/env/orca' }), '/env/orca')
  assert.equal(resolveOrcaPath(undefined, {}, '/home/someone'), '/home/someone/.config/orca/linux-orca-cli-shim/orca')
  assert.equal(resolveOrcaPath(undefined, { HOME: '/home/other/' }), '/home/other/.config/orca/linux-orca-cli-shim/orca')
  assert.equal(defaultOrcaPath('/root'), '/root/.config/orca/linux-orca-cli-shim/orca')
})

// Review r1 BLOCKING 5: a shared signal must not collect listeners, nor kill finished processes.
test('B5: finished queries release their abort listener and are never killed', async () => {
  const controller = new AbortController()
  let kills = 0
  const sync: ExecFileLike = (_f, _a, _o, cb) => {
    cb(null, '{"ok":true,"result":{}}', '')
    return { kill: () => kills++ }
  }
  const pending: (() => void)[] = []
  const async_: ExecFileLike = (_f, _a, _o, cb) => {
    pending.push(() => cb(null, '{"ok":true,"result":{}}', ''))
    return { kill: () => kills++ }
  }
  for (let i = 0; i < 32; i++) await runOrcaQuery('/bin/orca', { kind: 'run-list' }, { signal: controller.signal, exec: sync })
  const waiting = Array.from({ length: 32 }, () => runOrcaQuery('/bin/orca', { kind: 'run-list' }, { signal: controller.signal, exec: async_ }))
  assert.equal(getEventListeners(controller.signal, 'abort').length, 32, 'only the running ones listen')
  pending.forEach((done) => done())
  await Promise.all(waiting)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  controller.abort()
  assert.equal(kills, 0, 'nothing finished is killed')

  // A query still running when the signal aborts is killed once.
  const live = new AbortController()
  const hanging: ExecFileLike = () => ({ kill: () => kills++ })
  void runOrcaQuery('/bin/orca', { kind: 'run-list' }, { signal: live.signal, exec: hanging })
  live.abort()
  assert.equal(kills, 1)
})
