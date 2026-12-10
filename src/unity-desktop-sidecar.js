// Windows-native dialog sidecar: list and click the modal dialogs Unity puts on
// screen while its managed main thread is blocked.
//
// Why this has to be a separate process: a Unity main thread inside a modal
// message loop only pumps Win32 messages, so it cannot answer the broker — the
// dialog has to be observed from outside the editor. `tools/unity-desktop-sidecar`
// is that outside observer: a minimal Win32-only port of upstream Locus's desktop
// rules (Locus/src-tauri/src/unity_bridge/dialog.rs, UI Automation dropped), so
// `unity_dialog` works without the upstream desktop app.
//
// Lifecycle is deliberately simple: one sidecar process per call. A dialog query
// only happens when the editor is stuck, so a warm pool would cost more than it
// saves, while a fresh process recovers from anything by construction — spawn,
// write one NDJSON line, read one NDJSON line, kill on timeout.
//
// ## Never download an SDK
//
// Same contract as `src/csharp/sidecar.js`: the C# project is shipped as source
// and built on first use, and a machine without .NET is reported as
// `SidecarUnavailable` with `code: 'no_dotnet'` so the caller can fall back
// instead of the plugin quietly pulling hundreds of megabytes. The project has no
// NuGet dependencies at all, so that first `dotnet build` restores offline.

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Protocol version this client speaks; must match `Protocol.Version` in Protocol.cs. */
export const DESKTOP_SIDECAR_PROTOCOL_VERSION = 1

/** Every reason the sidecar can be unusable, each with a distinct recovery action. */
export const DESKTOP_SIDECAR_CODES = Object.freeze([
  'unsupported_platform',
  'no_dotnet',
  'build_failed',
  'spawn_failed',
  'start_failed',
  'write_failed',
  'timeout',
  'exited',
  'protocol',
  'invalid_response',
])

/** First `dotnet build` of the sidecar: restore plus compile, generously bounded. */
const BUILD_TIMEOUT_MS = 600_000
/** Listing dialogs is a window enumeration; it should answer in milliseconds. */
const LIST_TIMEOUT_MS = 15_000
/** A click polls for up to 5s for its dialog to close, so it needs more headroom. */
const CLICK_TIMEOUT_MS = 30_000
/** `dotnet --version` probe for the status report. */
const VERSION_TIMEOUT_MS = 30_000
const REQUEST_ID = '1'
const PROJECT_NAME = 'UnityDesktopSidecar'
const ASSEMBLY_NAME = `${PROJECT_NAME}.dll`
const TARGET_FRAMEWORK = 'net8.0'

/** Injected dependencies (tests only): spawn, runProcess, dotnetProgram, exists, … */
let dependencies = null
/** Memoized first build, so concurrent callers share one `dotnet build`. */
let buildState = null

/** The dialog sidecar is unavailable. Callers fall back; they never retry blindly. */
export class SidecarUnavailable extends Error {
  constructor(message, { code } = {}) {
    super(message)
    this.name = 'SidecarUnavailable'
    // `no_dotnet` is the common default: most machines that cannot run this
    // simply have no .NET on PATH.
    this.code = code ?? 'no_dotnet'
  }
}

/** The sidecar ran but refused or failed a specific request. */
export class DesktopSidecarError extends Error {
  constructor(message, { code = null } = {}) {
    super(message)
    this.name = 'DesktopSidecarError'
    this.code = code
  }
}

/**
 * Override process-level dependencies.
 *
 * Tests must not spawn a real `dotnet` (it would build a C# project on every
 * run), so this is the single seam: pass `null` to restore the real ones. It is
 * not a runtime configuration knob.
 */
export function configureDesktopSidecar(overrides = {}) {
  dependencies = overrides === null ? null : { ...(dependencies ?? {}), ...overrides }
  buildState = null
}

function deps() {
  return dependencies ?? {}
}

/** The C# project directory (`tools/unity-desktop-sidecar`). */
export function desktopSidecarProjectDir() {
  return (
    deps().projectDir ??
    resolve(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'unity-desktop-sidecar')
  )
}

/** The C# project file. */
export function desktopSidecarProjectPath() {
  return join(desktopSidecarProjectDir(), `${PROJECT_NAME}.csproj`)
}

/**
 * Build output: `bin/<configuration>/net8.0/UnityDesktopSidecar.dll`.
 *
 * Both configurations are accepted, and when both exist the newer one wins:
 * a developer who rebuilt Debug after changing a source file must not silently
 * keep running the stale Release assembly.
 */
export function desktopSidecarAssemblyPath({ configuration = null } = {}) {
  const root = join(desktopSidecarProjectDir(), 'bin')
  const configs = configuration === null ? ['Release', 'Debug'] : [configuration]
  const found = []
  for (const config of configs) {
    const candidate = join(root, config, TARGET_FRAMEWORK, ASSEMBLY_NAME)
    if (exists(candidate)) found.push(candidate)
  }
  if (found.length === 0) return join(root, configs[0], TARGET_FRAMEWORK, ASSEMBLY_NAME)
  found.sort((left, right) => mtimeMs(right) - mtimeMs(left))
  return found[0]
}

function mtimeMs(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

function exists(path) {
  const injected = deps().exists
  if (typeof injected === 'function') return Boolean(injected(path))
  return existsSync(path)
}

/** Windows only: the sidecar is a Win32 program and has no meaning elsewhere. */
function platformSupported() {
  const injected = deps().platformSupported
  if (typeof injected === 'boolean') return injected
  return process.platform === 'win32'
}

/**
 * Locate the `dotnet` host using PATH and `DOTNET_ROOT` only.
 *
 * Deliberately not `assets.js`'s resolver: that one downloads a runtime when it
 * finds none, which is exactly what this module must never do. Returning null
 * means "report no_dotnet".
 */
export function resolveDotnetProgram({ env = process.env } = {}) {
  if ('dotnetProgram' in deps()) return deps().dotnetProgram ?? null

  const isWindows = process.platform === 'win32'
  const fileName = isWindows ? 'dotnet.exe' : 'dotnet'
  const candidates = []
  const dotnetRoot = env.DOTNET_ROOT
  if (dotnetRoot) candidates.push(join(dotnetRoot, fileName))
  const pathVar = env.PATH ?? env.Path ?? ''
  for (const segment of pathVar.split(isWindows ? ';' : ':')) {
    if (segment) candidates.push(join(segment, fileName))
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return null
}

/** `dotnet --version`, or null when the host cannot run the sidecar at all. */
export async function dotnetVersion({ env = process.env } = {}) {
  const injected = deps().probeDotnet
  if (injected) return await injected({ env })

  const program = resolveDotnetProgram({ env })
  if (program === null) return null
  const run = deps().runProcess ?? runProcess
  let result
  try {
    result = await run(program, ['--version'], { env: childEnv(env), timeoutMs: VERSION_TIMEOUT_MS })
  } catch {
    return null
  }
  if (result.code !== 0) return null
  const version = String(result.stdout ?? '').trim()
  return /^\d+\.\d+\.\d+/.test(version) ? version : null
}

/**
 * A status report that never throws: the tool layer uses it to explain why the
 * native dialog path is or is not available on this machine.
 */
export async function desktopSidecarStatus({ env = process.env } = {}) {
  const supported = platformSupported()
  const program = resolveDotnetProgram({ env })
  const built = exists(desktopSidecarAssemblyPath())
  const status = {
    available: supported && program !== null && built,
    platform: process.platform,
    built,
  }
  if (!supported) {
    status.reason = 'unsupported_platform'
    status.message = 'native dialog inspection only runs on Windows.'
    return status
  }
  if (program !== null) status.dotnet = program
  const version = await dotnetVersion({ env })
  if (version !== null) status.dotnetVersion = version
  if (!status.available) {
    if (program === null) {
      status.reason = 'no_dotnet'
      status.message = 'the desktop dialog sidecar needs a local .NET 8+ runtime; none was found on PATH.'
    } else {
      status.reason = 'not_built'
      status.message = 'the desktop dialog sidecar is not built yet; the first call builds it.'
    }
  }
  return status
}

/**
 * Make sure the sidecar can run: right platform, a .NET host, a built assembly.
 *
 * Everything that makes this impossible throws `SidecarUnavailable`; a request
 * that runs but fails throws `DesktopSidecarError` instead, so the caller can
 * tell "this machine cannot do it" from "this dialog is gone".
 */
export async function ensureDesktopSidecar({ env = process.env, build = true } = {}) {
  if (!platformSupported()) {
    throw new SidecarUnavailable(
      `the desktop dialog sidecar only runs on Windows (this host is ${process.platform}).`,
      { code: 'unsupported_platform' },
    )
  }
  const program = resolveDotnetProgram({ env })
  if (program === null) {
    throw new SidecarUnavailable(
      'no .NET runtime found on PATH: the desktop dialog sidecar needs a local .NET 8+ runtime to host its Win32 helpers.',
      { code: 'no_dotnet' },
    )
  }
  const assembly = await ensureBuilt({ env, build, program })
  return { program, assembly }
}

/** Reuse an existing build, otherwise run `dotnet build -c Release` once per process. */
async function ensureBuilt({ env, build, program }) {
  const injected = deps().ensureBuilt
  if (injected) return await injected({ env, program })

  const existing = desktopSidecarAssemblyPath()
  if (exists(existing)) return existing
  if (!build) {
    throw new SidecarUnavailable(
      'the desktop dialog sidecar has not been built and building is disabled.',
      { code: 'build_failed' },
    )
  }
  if (buildState === null) {
    buildState = buildSidecar({ env, program }).catch((error) => {
      // Do not cache a failure: the next call should be free to try again once
      // the user installs the runtime or fixes the build.
      buildState = null
      throw error
    })
  }
  return await buildState
}

async function buildSidecar({ env, program }) {
  const projectPath = desktopSidecarProjectPath()
  if (!exists(projectPath)) {
    throw new SidecarUnavailable(
      `the desktop dialog sidecar project is missing at ${projectPath}.`,
      { code: 'build_failed' },
    )
  }
  const run = deps().runProcess ?? runProcess
  let result
  try {
    result = await run(program, ['build', projectPath, '-c', 'Release', '--nologo', '--verbosity', 'quiet'], {
      env: childEnv(env),
      timeoutMs: BUILD_TIMEOUT_MS,
      cwd: desktopSidecarProjectDir(),
    })
  } catch (error) {
    throw new SidecarUnavailable(`building the desktop dialog sidecar failed: ${error.message}`, {
      code: 'build_failed',
    })
  }
  if (result.code !== 0) {
    throw new SidecarUnavailable(`building the desktop dialog sidecar failed: ${processTail(result)}`, {
      code: 'build_failed',
    })
  }
  const assembly = desktopSidecarAssemblyPath()
  if (!exists(assembly)) {
    throw new SidecarUnavailable(`building the desktop dialog sidecar produced no ${ASSEMBLY_NAME}.`, {
      code: 'build_failed',
    })
  }
  return assembly
}

function processTail(result) {
  const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim()
  return text.length > 800 ? text.slice(-800) : text || 'no output'
}

/**
 * Child environment.
 *
 * `DOTNET_CLI_HOME` must be writable: `dotnet` writes a first-run sentinel into
 * `$HOME/.dotnet` and a read-only home (sandbox, CI image) makes it fail before
 * it ever restores. Honors an externally set value so the build script and this
 * client can share one directory.
 */
function childEnv(env = process.env) {
  return {
    ...env,
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
  }
}

/** Run one process and collect its output; a timeout kills it and rejects. */
function runProcess(program, args, { env = process.env, timeoutMs = 60_000, cwd = null } = {}) {
  const spawnFn = deps().spawn ?? spawn
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawnFn(program, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env,
        cwd: cwd ?? undefined,
      })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        // already exited
      }
      reject(new DesktopSidecarError(`${program} timed out after ${Math.round(timeoutMs / 1000)}s`, { code: 'timeout' }))
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ code: code ?? (signal ? 1 : 0), signal, stdout, stderr })
    })
  })
}

/**
 * Send one request to a fresh sidecar process and return its response envelope.
 *
 * One process per request means every failure mode is local: a hung enumeration
 * is a timeout that kills the process, a crash before the reply is an `exited`
 * error carrying the stderr tail, and neither can poison a later call.
 */
export async function requestDesktopSidecar(method, params = {}, { timeoutMs = LIST_TIMEOUT_MS, env = process.env, build = true } = {}) {
  if (typeof method !== 'string' || method.length === 0) {
    throw new DesktopSidecarError('requestDesktopSidecar needs a method name.', { code: 'invalid_params' })
  }
  const { program, assembly } = await ensureDesktopSidecar({ env, build })
  const request = { id: REQUEST_ID, method, params }
  const response = await exchange({ program, assembly, request, timeoutMs, env })
  if (response?.ok !== true) {
    const code = String(response?.error?.code ?? 'sidecar_error')
    const message = String(response?.error?.message ?? `${method} failed`)
    if (code === 'unsupported_platform') throw new SidecarUnavailable(message, { code })
    throw new DesktopSidecarError(message, { code })
  }
  return response.result ?? {}
}

function exchange({ program, assembly, request, timeoutMs, env }) {
  const spawnFn = deps().spawn ?? spawn
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawnFn(program, [assembly], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env,
      })
    } catch (error) {
      reject(
        new SidecarUnavailable(`could not start the desktop dialog sidecar: ${error.message}`, { code: 'spawn_failed' }),
      )
      return
    }

    let settled = false
    let buffer = ''
    let stderr = ''
    let timer = null

    const settle = (finish, value) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      try {
        child.kill()
      } catch {
        // already exited
      }
      finish(value)
    }

    timer = setTimeout(() => {
      settle(
        reject,
        new DesktopSidecarError(
          `the desktop dialog sidecar did not answer ${request.method} within ${Math.round(timeoutMs / 1000)}s`,
          { code: 'timeout' },
        ),
      )
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => {
      buffer += String(chunk)
      let lineEnd = buffer.indexOf('\n')
      while (lineEnd >= 0) {
        const line = buffer.slice(0, lineEnd).trim()
        buffer = buffer.slice(lineEnd + 1)
        lineEnd = buffer.indexOf('\n')
        if (line.length === 0) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          settle(
            reject,
            new DesktopSidecarError(
              `the desktop dialog sidecar wrote a line that is not JSON: ${truncate(line)}`,
              { code: 'protocol' },
            ),
          )
          return
        }
        if (message?.id !== undefined && message?.id !== null && String(message.id) !== String(request.id)) {
          settle(
            reject,
            new DesktopSidecarError(
              `the desktop dialog sidecar answered request ${String(message.id)}, expected ${String(request.id)}.`,
              { code: 'protocol' },
            ),
          )
          return
        }
        settle(resolvePromise, message)
        return
      }
    })

    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })

    child.on('error', (error) => {
      settle(
        reject,
        new SidecarUnavailable(`could not start the desktop dialog sidecar: ${error.message}`, { code: 'spawn_failed' }),
      )
    })
    child.on('exit', (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code}`
      const tail = stderr.trim()
      settle(
        reject,
        new DesktopSidecarError(
          `the desktop dialog sidecar exited (${reason}) before answering ${request.method}` +
            (tail.length > 0 ? `: ${truncate(tail, 400)}` : '.'),
          { code: 'exited' },
        ),
      )
    })
    child.stdin?.on('error', () => {
      // EPIPE is expected when the process died early; `exit` reports the cause.
    })

    try {
      child.stdin.write(`${JSON.stringify(request)}\n`)
      // Closing stdin is the sidecar's stop condition: it answers the line it
      // already read and then returns 0 instead of waiting for more input.
      child.stdin.end()
    } catch (error) {
      settle(
        reject,
        new DesktopSidecarError(`could not write to the desktop dialog sidecar: ${error.message}`, {
          code: 'write_failed',
        }),
      )
    }
  })
}

function truncate(text, limit = 200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}...`
}

/**
 * Every modal dialog currently open for `pid`.
 *
 * `projectRoot` is accepted for parity with the other sidecar helpers and for
 * error context; the sidecar itself is process-scoped, because that is the only
 * identity a blocked editor can be found by.
 */
export async function listDialogs({ pid, projectRoot = null, timeoutMs = LIST_TIMEOUT_MS, env = process.env } = {}) {
  const processId = normalizePid(pid, 'listDialogs')
  const result = await requestDesktopSidecar('list_dialogs', { pid: processId }, { timeoutMs, env })
  return {
    dialogs: Array.isArray(result?.dialogs) ? result.dialogs.map(normalizeDialog) : [],
  }
}

/** Pick one choice of one dialog, and wait for the dialog to close. */
export async function clickDialog({ pid, dialogId, choiceId, timeoutMs = CLICK_TIMEOUT_MS, env = process.env } = {}) {
  const processId = normalizePid(pid, 'clickDialog')
  if (typeof dialogId !== 'string' || dialogId.length === 0) {
    throw new DesktopSidecarError('clickDialog needs a non-empty dialogId.', { code: 'invalid_params' })
  }
  if (typeof choiceId !== 'string' || choiceId.length === 0) {
    throw new DesktopSidecarError('clickDialog needs a non-empty choiceId.', { code: 'invalid_params' })
  }
  const result = await requestDesktopSidecar('click', { pid: processId, dialogId, choiceId }, { timeoutMs, env })
  const clicked = Boolean(result?.clicked)
  const outcome = { clicked, status: normalizeClickStatus(result?.status, clicked) }
  if (typeof result?.message === 'string' && result.message.length > 0) outcome.message = result.message
  return outcome
}

/**
 * Domain-reload sub-phase from the editor's main-thread instruction pointer
 * (upstream state probe tier T1, `state_probe.rs`).
 *
 * Windows only. The probe reads the main thread's RIP and resolves the
 * containing module's PDB symbol; without that PDB the answer is `in_engine`
 * plus a note — never a guessed phase.
 */
export async function reloadPhase({ pid, mainThreadId = null, timeoutMs = LIST_TIMEOUT_MS, env = process.env } = {}) {
  const processId = normalizePid(pid, 'reloadPhase')
  const params = { pid: processId }
  if (Number.isSafeInteger(mainThreadId) && mainThreadId > 0) params.mainThreadId = mainThreadId
  const result = await requestDesktopSidecar('reload_phase', params, { timeoutMs, env })
  return {
    supported: result?.supported === true,
    phase: typeof result?.phase === 'string' ? result.phase : 'unknown',
    symbol: typeof result?.symbol === 'string' ? result.symbol : null,
    module: typeof result?.module === 'string' ? result.module : null,
    threadId: Number(result?.threadId ?? 0),
    note: typeof result?.note === 'string' ? result.note : null,
  }
}

/** Ask a live sidecar process to report its protocol version and host (diagnostics). */
export async function probeDesktopSidecar({ timeoutMs = LIST_TIMEOUT_MS, env = process.env } = {}) {
  const result = await requestDesktopSidecar('ping', {}, { timeoutMs, env })
  const reported = Number(result?.protocolVersion ?? 0)
  if (reported !== DESKTOP_SIDECAR_PROTOCOL_VERSION) {
    throw new SidecarUnavailable(
      `the desktop dialog sidecar speaks protocol ${reported || 'unknown'}, expected ${DESKTOP_SIDECAR_PROTOCOL_VERSION}; delete tools/unity-desktop-sidecar/bin and retry.`,
      { code: 'build_failed' },
    )
  }
  return {
    protocolVersion: reported,
    platform: typeof result?.platform === 'string' ? result.platform : null,
    supported: Boolean(result?.supported),
    framework: typeof result?.framework === 'string' ? result.framework : null,
  }
}

function normalizePid(pid, caller) {
  const value = Number(pid)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DesktopSidecarError(`${caller} needs a positive process id (got ${String(pid)}).`, {
      code: 'invalid_params',
    })
  }
  return value
}

function normalizeDialog(dialog) {
  return {
    dialogId: String(dialog?.dialogId ?? ''),
    hwnd: Number(dialog?.hwnd ?? 0),
    title: String(dialog?.title ?? ''),
    message: String(dialog?.message ?? ''),
    choices: Array.isArray(dialog?.choices)
      ? dialog.choices.map((choice) => ({
          id: String(choice?.id ?? ''),
          label: String(choice?.label ?? ''),
        }))
      : [],
    blocked: Boolean(dialog?.blocked),
  }
}

function normalizeClickStatus(status, clicked) {
  if (status === 'clicked' || status === 'dialog_gone' || status === 'choice_not_found') return status
  // An unknown status must not be reported as success: fall back to the boolean
  // the sidecar sent, which is the field the caller actually acts on.
  return clicked ? 'clicked' : 'dialog_gone'
}
