// The only Orca CLI invocations this plugin may make. Pure: no Node or Orca APIs, so the tests
// can check it directly. Every query is read-only; nothing here sends, replies, denies, checks
// (which would consume a coordinator's mail) or mutates workers, tasks or runs.

export type OrcaQuery =
  | { kind: 'run-list' }
  | { kind: 'task-list'; runId: string }
  | { kind: 'worker-list'; runId: string }
  | { kind: 'worker-show'; dispatchId: string }
  | { kind: 'inbox'; runId: string }

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const MAX_ID_LENGTH = 128

export class AllowlistError extends Error {
  readonly code = 'invalid_params'
  constructor(message: string) {
    super(message)
    this.name = 'AllowlistError'
  }
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && ID_PATTERN.test(value)
}

function requireId(value: unknown, what: string): string {
  if (!isValidId(value)) throw new AllowlistError(`invalid ${what}: ${JSON.stringify(value)}`)
  return value
}

/** The argument array for one allowlisted query; throws for anything else. */
export function buildArgs(query: OrcaQuery): string[] {
  const q = query as { kind?: unknown; runId?: unknown; dispatchId?: unknown }
  switch (q?.kind) {
    case 'run-list':
      return ['orchestration', 'run-list', '--environment', 'local', '--json']
    case 'task-list':
      return ['orchestration', 'task-list', '--environment', 'local', '--run', requireId(q.runId, 'run id'), '--json']
    case 'worker-list':
      return ['orchestration', 'worker-list', '--environment', 'local', '--run', requireId(q.runId, 'run id'), '--json']
    case 'worker-show':
      return ['orchestration', 'worker-show', '--dispatch', requireId(q.dispatchId, 'dispatch id'), '--json']
    case 'inbox':
      return [
        'orchestration',
        'inbox',
        '--terminal',
        `run:${requireId(q.runId, 'run id')}`,
        '--limit',
        '100',
        '--full',
        '--json'
      ]
    default:
      throw new AllowlistError(`query not allowlisted: ${JSON.stringify(q?.kind)}`)
  }
}

const ID = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}'
const ALLOWED_ARGV: RegExp[] = [
  /^orchestration run-list --environment local --json$/,
  new RegExp(`^orchestration task-list --environment local --run ${ID} --json$`),
  new RegExp(`^orchestration worker-list --environment local --run ${ID} --json$`),
  new RegExp(`^orchestration worker-show --dispatch ${ID} --json$`),
  new RegExp(`^orchestration inbox --terminal run:${ID} --limit 100 --full --json$`)
]

/** Second gate, right before execFile: the exact argv must match one allowlisted shape. */
export function assertAllowedArgv(argv: readonly unknown[]): void {
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string' || a.includes(' ') || a.length === 0)) {
    throw new AllowlistError('argv must be non-empty strings without spaces')
  }
  const joined = argv.join(' ')
  if (!ALLOWED_ARGV.some((re) => re.test(joined))) {
    throw new AllowlistError(`command not allowlisted: ${joined.slice(0, 120)}`)
  }
}
