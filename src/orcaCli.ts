// Runs one allowlisted, read-only Orca CLI query with execFile: no shell, argument arrays only,
// a timeout and an output cap. Nothing else in the plugin spawns processes.
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { assertAllowedArgv, buildArgs, type OrcaQuery } from './allowlist.ts'

export const SHIM_RELATIVE_PATH = '.config/orca/linux-orca-cli-shim/orca'
export const QUERY_TIMEOUT_MS = 10_000
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; shell: false; windowsHide: true; encoding: 'utf8' },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => unknown

export class OrcaQueryError extends Error {
  readonly code = 'action_failed'
  constructor(message: string) {
    super(message)
    this.name = 'OrcaQueryError'
  }
}

/** The Linux CLI shim under the current user's home directory. */
export function defaultOrcaPath(home: string = safeHome()): string {
  return `${home.replace(/\/+$/, '')}/${SHIM_RELATIVE_PATH}`
}

function safeHome(): string {
  try {
    return homedir()
  } catch {
    return '~'
  }
}

/** The executable: the setting when set, else $ORCA_CLI_COMMAND, else the shim in $HOME. */
export function resolveOrcaPath(setting: unknown, env: Record<string, string | undefined>, home?: string): string {
  if (typeof setting === 'string' && setting.trim()) return setting.trim()
  const fromEnv = env.ORCA_CLI_COMMAND
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  return defaultOrcaPath(home ?? env.HOME ?? safeHome())
}

export function runOrcaQuery(
  exe: string,
  query: OrcaQuery,
  options: { signal?: AbortSignal; exec?: ExecFileLike } = {}
): Promise<unknown> {
  let args: string[]
  try {
    args = buildArgs(query)
    assertAllowedArgv(args)
  } catch (err) {
    return Promise.reject(err)
  }
  if (!exe || /[\n\r\0]/.test(exe)) return Promise.reject(new OrcaQueryError('invalid Orca executable path'))
  const run = options.exec ?? (execFile as unknown as ExecFileLike)
  const signal = options.signal
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OrcaQueryError('cancelled'))
      return
    }
    let finished = false
    let child: { kill?: () => void } | undefined
    // Kill only a process still running; the listener is removed as soon as the query ends.
    const onAbort = (): void => {
      if (!finished) child?.kill?.()
    }
    child = run(
      exe,
      args,
      { timeout: QUERY_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, shell: false, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        finished = true
        signal?.removeEventListener('abort', onAbort)
        child = undefined
        if (error) {
          reject(new OrcaQueryError(`${args.slice(0, 2).join(' ')} failed: ${error.message.split('\n')[0]}`))
          return
        }
        try {
          const json = JSON.parse(stdout) as { ok?: unknown; error?: { message?: unknown } }
          if (json && json.ok === false) {
            reject(new OrcaQueryError(`${args[1]}: ${String(json.error?.message ?? 'failed')}`))
            return
          }
          resolve(json)
        } catch {
          reject(new OrcaQueryError(`${args[1]}: output is not JSON`))
        }
      }
    ) as { kill?: () => void } | undefined
    if (finished) child = undefined
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}
