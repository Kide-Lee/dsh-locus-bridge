// `unity_recompile`: apply pending C# changes through compilation and domain
// reload, and wait until the result (or Unity's own verdict) is known.
//
// Wire flow (LocusBridge.cs `request_recompile` / `get_compile_result` /
// `get_reload_state`):
//   1. request_recompile {schema:1, syncMode, paths, reason, operationId}
//      → broker answers `recompile_started` once the requested compile STARTED.
//   2. The domain reload then drops the connection. Poll `get_compile_result`
//      on a freshly reconnected client (the broker answers it natively from
//      its register while the managed side is busy reloading):
//        starting | pending          → keep waiting
//        ok | not_needed            → converged
//        error:<diagnostics>        → compile failed
//        recompile_result_operation_mismatch → another compile owns the register
//   3. If the editor was already compiling, `request_recompile` answers
//      `recompile_in_progress; operation_id=<id>; …`: adopt that operation.
//
// The control flow mirrors upstream `unity_bridge/mod.rs`
// (`recompile_and_wait`, ~L7598-7794) rather than the older "one request and
// wait" model:
//
//   * Before requesting, an already-running reload is waited out
//     (`wait_for_existing_reload`), so a compile this caller did not start is
//     never mistaken for its own.
//   * An adopted compile is watched, then THIS caller requests its own compile:
//     the adopted one may have started before the current sources were on disk.
//     A second `recompile_in_progress` after that wait is a failure, not a
//     third adoption (`adopted_operation` is a boolean upstream).
//   * `native_main_thread_unresponsive` means the request never reached Unity's
//     main thread; it is awaited until the editor loop pumps and then resent.
//   * `not_needed` is settled: wait until Unity is neither compiling nor
//     importing (two consecutive idle reads, up to 120s), and if the
//     convergence serial advanced, report the follow-up compile as compiled.
//   * A whole-operation ceiling (`RECOMPILE_TOTAL_TIMEOUT = 300s`) bounds
//     everything; a separate 180s budget bounds continuous main-thread
//     unresponsiveness, because compiles and imports legitimately hold the
//     main thread for tens of seconds.

import { randomUUID } from 'node:crypto'
import { getClient } from './client-pool.js'
import { editorHealth } from './health.js'
import { hotReload } from './hotreload.js'
import { LocusError } from './locus-client.js'
import { BROKER_ERRORS } from './protocol.js'

/** Poll cadence, from upstream's recompile loop (`sleep(500ms)`). */
const POLL_INTERVAL_MS = 500
/** Per-read timeout for the compile-result register (`RECOMPILE_POLL_TIMEOUT`). */
const POLL_TIMEOUT_MS = 4_000
/**
 * Consecutive operation-mismatch reads tolerated before declaring the register
 * taken over (`RECOMPILE_OPERATION_MISMATCH_LIMIT = 20`). Unity can answer
 * mismatch for a moment while our own compile is still being registered.
 */
const OPERATION_MISMATCH_LIMIT = 20
/** `RECOMPILE_START_CONFIRM_TIMEOUT`: after this, reconcile the persisted state. */
const DEFAULT_START_TIMEOUT_MS = 90_000
/**
 * `RECOMPILE_TOTAL_TIMEOUT`: one recompile may not take longer than this in
 * total, however busy the editor is.
 */
const DEFAULT_CONVERGE_TIMEOUT_MS = 300_000
/**
 * `RECOMPILE_UNRESPONSIVE_BUDGET`: continuous main-thread unresponsiveness one
 * recompile tolerates. Compiles, imports and post-reload initializers
 * legitimately hold the main thread for tens of seconds; only a stall past this
 * budget ends the wait.
 */
const DEFAULT_UNRESPONSIVE_BUDGET_MS = 180_000
/** `RECOMPILE_BUSY_PERIODIC_CHECK`: how often a healthy-looking loop re-checks health. */
const BUSY_PERIODIC_CHECK_MS = 5_000
/** `RECOMPILE_BUSY_RECHECK_INTERVAL`: re-check cadence while the main thread is away. */
const BUSY_RECHECK_MS = 1_000
/**
 * After a "not needed" verdict, how long to wait for Unity to finish any
 * compile or import that follows it, and how many consecutive idle reads
 * (500ms apart) count as settled (`RECOMPILE_SETTLE_TIMEOUT` /
 * `RECOMPILE_SETTLE_IDLE_READS`).
 */
const SETTLE_TIMEOUT_MS = 120_000
const SETTLE_IDLE_READS = 2
const SETTLE_POLL_MS = 500
/** How long an already-running reload may take before the request is refused. */
const EXISTING_RELOAD_TIMEOUT_MS = 180_000

const CONVERGED = new Set(['ok', 'not_needed'])
const PENDING = new Set(['starting', 'pending'])
const MISMATCH = 'recompile_result_operation_mismatch'

/** Editor statuses that cannot host a recompile. */
export function assertRecompileableStatus(status) {
  if (status === 'playing' || status === 'playing_paused') {
    throw new Error(
      `Unity Editor status is "${status}". Recompilation requires Edit Mode; use unity_play_mode with mode "edit" first.`,
    )
  }
  if (status !== 'editing') throw new Error(`Unity Editor status is "${status}"; wait for a connected editor.`)
}

/**
 * How `unity_recompile` reaches the disk→domain step (contracts.md §2.3).
 *
 *   compile — `request_recompile`: the classic full request, optionally syncing
 *             assets first.
 *   scripts — `request_script_reload`: Unity reimports changed scripts and
 *             compiles on the next delayCall (payload LocusBridge.cs:1974-1993,
 *             which answers `reload_requested`). No asset sync, no diagnostics
 *             register: it says "asked", not "converged".
 *   auto    — classify the edited paths with `unity_hot_reload` first, and only
 *             fall through to `compile` when a change needs a real compile (or
 *             when nothing at all is hot-patchable).
 */
const RECOMPILE_MODES = Object.freeze(['auto', 'compile', 'scripts'])

function assertRecompileMode(mode) {
  if (!RECOMPILE_MODES.includes(mode)) {
    throw new Error(`Invalid mode '${mode}'. Allowed values: ${RECOMPILE_MODES.join(', ')}.`)
  }
}

/** Request body for the payload's `request_script_reload` (§2.3). */
export function scriptReloadPayload({ paths = [], reason = '', operationId } = {}) {
  // The payload reads only the reason today (`request_script_reload` uses it
  // for the Console line) but forwarding paths/operationId costs nothing and
  // keeps the two paths' request shapes parallel.
  return JSON.stringify({ schema: 1, paths, reason: reason || 'dsh-locus-bridge recompile', operationId })
}

/**
 * Ask Unity to reimport changed scripts and compile, without waiting for a
 * convergence verdict.
 *
 * Deliberately NOT routed through {@link recompile}'s convergence loop: this
 * message is fire-and-forget by design (the payload schedules the reload on a
 * delayCall), so there is no compile register to poll and pretending otherwise
 * would report a compile that may never have started.
 *
 * @returns {{mode:'scripts', status:'reload_requested', message:string,
 *   operationId:string, startedAt:number, elapsedMs:number, adopted:false}}
 */
export async function requestScriptReload(target, options = {}) {
  const {
    paths = [],
    reason = '',
    operationId = `dsh-${randomUUID()}`,
    signal,
    onPhase = () => {},
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  } = options
  if (signal?.aborted) throw new Error('cancelled')
  const changed = normalizeChangedPaths(paths, target.projectRoot ?? options.projectRoot)
  onPhase('Requesting a script recompile')
  const startedAt = Date.now()
  const client = await getClient(target)
  const response = await client.request('request_script_reload', scriptReloadPayload({ paths: changed, reason, operationId }), {
    timeoutMs: startTimeoutMs,
  })
  if (!response?.ok) throw new LocusError(String(response?.error ?? 'request_script_reload failed'))
  const message = String(response.message ?? '').trim() || 'reload_requested'
  onPhase('Unity scheduled the script reload')
  return {
    mode: 'scripts',
    status: message === 'reload_requested' ? 'reload_requested' : message,
    message,
    operationId,
    startedAt,
    elapsedMs: Date.now() - startedAt,
    adopted: false,
  }
}

/**
 * `unity_recompile` with a mode (§2.3).
 *
 * `mode: 'auto'` classifies first: a change that is entirely hot-patchable is
 * reported as such and nothing is recompiled; anything else (or an empty path
 * list, where there is nothing to classify) falls through to the normal
 * compile. Classification failures never block the compile — an unreadable
 * script or a missing compile service must still leave the classic path
 * working.
 *
 * @param {{projectRoot?: string, pipe?: string}} target
 * @param {object} options  everything {@link recompile} accepts, plus `mode`
 * @returns {Promise<object>} recompile's result, extended with `mode` and, for
 *   `auto`, the `classification` that decided the outcome
 */
export async function runRecompile(target, options = {}) {
  const mode = options.mode ?? 'compile'
  assertRecompileMode(mode)

  if (mode === 'scripts') return requestScriptReload(target, options)

  if (mode !== 'auto') return { ...(await recompile(target, options)), mode: 'compile' }

  let classification = null
  let classificationError = null
  const paths = normalizeChangedPaths(options.paths ?? [], target.projectRoot ?? options.projectRoot)
  if (paths.length > 0) {
    try {
      classification = await hotReload(target, { paths, dryRun: true, signal: options.signal, onPhase: options.onPhase })
    } catch (error) {
      // Abort must not be swallowed into a compile.
      if (options.signal?.aborted || error?.message === 'cancelled') throw error
      classificationError = error?.message ?? String(error)
    }
  }

  if (classification && classification.needCompile.length === 0 && classificationIsHot(classification)) {
    return {
      mode: 'hot',
      status: 'hot',
      message: 'every edited path is hot-patchable; nothing was recompiled',
      operationId: null,
      elapsedMs: 0,
      adopted: false,
      classification,
    }
  }

  const result = await recompile(target, options)
  return { ...result, mode: 'compile', classification, classificationError }
}

/** Render the classification part of a `mode: 'auto'` outcome, or '' when there was none. */
export function formatClassification(classification, classificationError = null) {
  if (classificationError) return `Hot reload classification was unavailable (${classificationError}); the compile ran anyway.`
  if (!classification) return ''
  const lines = []
  for (const entry of classification.needCompile) {
    lines.push(`  needs compile: ${entry.path}${entry.reason ? ` — ${entry.reason}` : ''}`)
  }
  for (const entry of classification.failed) {
    lines.push(`  not classifiable: ${entry.path}${entry.error ? ` — ${entry.error}` : ''}`)
  }
  const hotPaths = classification.files
    ? classification.files.filter((file) => file.state === 'hot').map((file) => file.path)
    : [...new Set(classification.hot.map((entry) => entry.path))]
  for (const path of hotPaths) lines.push(`  hot-patchable: ${path}`)
  return lines.length > 0 ? lines.join('\n') : ''
}

/**
 * Whether every classified file is hot-patchable.
 *
 * `hot` only carries detourable methods, so a file judged hot without a method
 * body (a comment-only edit) appears only in `files`; treating that as "nothing
 * is hot" would force a needless compile.
 */
function classificationIsHot(classification) {
  if (Array.isArray(classification.files) && classification.files.length > 0) {
    return classification.files.every((file) => file.state === 'hot')
  }
  return classification.hot.length > 0
}

/** Keep only project-relative asset paths Locus accepts in a recompile request. */
export function normalizeChangedPaths(paths, projectRoot) {
  const list = Array.isArray(paths) ? paths : paths ? [paths] : []
  return list
    .map((value) => String(value ?? '').trim().replaceAll('\\', '/'))
    .filter(Boolean)
    .map((value) => {
      if (!projectRoot) return value
      const root = String(projectRoot).replaceAll('\\', '/').replace(/\/+$/, '')
      return value.toLowerCase().startsWith(root.toLowerCase() + '/') ? value.slice(root.length + 1) : value
    })
    .filter((value) => /^(Assets|Packages)\//.test(value))
}

/** The recompile request body Locus parses (`RecompileRequestPayload`). */
export function recompilePayload({ syncMode = 'none', paths = [], reason = '', operationId }) {
  if (!['none', 'targeted', 'full'].includes(syncMode)) {
    throw new Error(`Invalid syncMode '${syncMode}'. Allowed values: none, targeted, full.`)
  }
  if (syncMode === 'targeted' && paths.length === 0) {
    throw new Error('syncMode "targeted" requires at least one Assets/ or Packages/ path.')
  }
  return JSON.stringify({ schema: 1, syncMode, paths, reason: reason || 'dsh-locus-bridge recompile', operationId })
}

/** Extract `operation_id=<id>` from a `recompile_in_progress; …` rejection. */
export function adoptedOperationId(error) {
  const text = String(error ?? '').trim()
  if (!text.startsWith('recompile_in_progress')) return null
  const match = /operation_id=([^;\s]*)/.exec(text)
  return match && match[1].trim() ? match[1].trim() : null
}

/**
 * Whether a broker rejection only means "the editor is between domains".
 *
 * Mirrors upstream `is_transient_broker_error` (`unity_bridge/mod.rs`), which is
 * an exact match on three codes. The previous regex here accepted any `native_*`
 * prefix, so a real broker refusal (for example `native_payload_too_large`) was
 * silently retried for the whole convergence budget instead of surfacing.
 */
export function isTransientBrokerError(error) {
  const value = String(error ?? '').trim()
  return (
    value === BROKER_ERRORS.MANAGED_RELOADING ||
    value === BROKER_ERRORS.MANAGED_NOT_READY ||
    value === BROKER_ERRORS.RELOAD_INTERRUPTED
  )
}

/**
 * Broker refusals that mean "the editor is busy right now", mirroring upstream
 * `is_main_thread_unresponsive_error` plus the older-plugin unresponsive code.
 * These say nothing about the compile itself, so they are waited out.
 */
export function isBusyError(error) {
  const value = String(error ?? '').trim()
  return value === BROKER_ERRORS.MAIN_THREAD_UNRESPONSIVE || value === 'native_main_thread_unresponsive'
}

function isTransportFailure(error) {
  return error instanceof LocusError && (error.notExecuted || error.code === undefined)
}

function isRequestTimeout(error) {
  return error?.message === 'locus_request_timeout' || error?.code === BROKER_ERRORS.REQUEST_TIMED_OUT
}

async function sleep(ms, signal) {
  if (signal?.aborted) throw new Error('cancelled')
  await new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    signal?.addEventListener?.('abort', done, { once: true })
  })
  if (signal?.aborted) throw new Error('cancelled')
}

/** Health snapshot, or null when the broker cannot answer it (older broker). */
async function tryHealth(target) {
  try {
    return await editorHealth(target, { getClient, captureStack: false })
  } catch {
    return null
  }
}

/**
 * One recompile's main-thread liveness budget, mirroring upstream
 * `EditorBusyTracker`: `check` returns true while the main thread is away but
 * still within the 180s budget, false when it pumps, and throws once waiting
 * stops being reasonable.
 */
class EditorBusyTracker {
  constructor({ budgetMs, signal }) {
    this.budgetMs = budgetMs
    this.signal = signal
    this.awaySince = 0
    this.lastCheck = 0
    // Older brokers answer no health request at all. Without that evidence the
    // caller falls back to "how long since a usable compile answer" so a silent
    // editor still fails instead of waiting for the total budget.
    this.healthAvailable = false
    this.lastAnswerAt = Date.now()
  }

  async check(target) {
    const health = await tryHealth(target)
    this.lastCheck = Date.now()
    if (health) this.healthAvailable = true
    if (!health || health.responsive !== false) {
      this.awaySince = 0
      return false
    }
    if (this.awaySince === 0) this.awaySince = Date.now()
    const awayFor = Date.now() - this.awaySince
    if (awayFor >= this.budgetMs) {
      throw await convergenceTimeout(target, {
        reason: 'the editor reports itself unresponsive',
        elapsedMs: awayFor,
        budgetMs: this.budgetMs,
        health,
      })
    }
    return true
  }

  async checkPeriodically(target) {
    if (this.lastCheck && Date.now() - this.lastCheck < BUSY_PERIODIC_CHECK_MS) return
    await this.check(target)
  }
}

/** A failure that says how long it waited, what state it last saw, and why. */
async function convergenceTimeout(target, { last, activeId, reason, elapsedMs, budgetMs, health }) {
  const evidence = health ?? (await tryHealth(target))
  const diagnosis = evidence?.diagnosis ? ` Editor health: ${evidence.diagnosis}.` : ''
  const state = last || activeId ? ` (last state "${last ?? 'unknown'}", operation ${activeId ?? 'unknown'})` : ''
  return new Error(
    `recompile did not converge within ${Math.max(1, Math.round(budgetMs / 1000))}s` +
      `${state}: ${reason}; it may still finish in Unity.${diagnosis}`,
  )
}

/** Read `session_id` + `converged_serial` without failing the whole call. */
async function fetchReloadBaseline(target) {
  try {
    const state = await readReloadState(target, { timeoutMs: POLL_TIMEOUT_MS })
    return {
      sessionId: typeof state.session_id === 'string' ? state.session_id : '',
      convergedSerial: Number.isFinite(state.converged_serial) ? Number(state.converged_serial) : 0,
    }
  } catch {
    return null
  }
}

/**
 * A compile that ran after the request rebuilt and loaded assemblies: the
 * serial only advances once new assemblies are loaded (or the editor process
 * changed, which also loaded the current sources). Mirrors upstream
 * `follow_up_compile_converged`.
 */
function followUpCompileConverged(baseline, settled) {
  if (!baseline || !settled) return false
  const settledSession = typeof settled.session_id === 'string' ? settled.session_id : ''
  if (baseline.sessionId === settledSession) {
    const serial = Number(settled.converged_serial)
    return Number.isFinite(serial) && serial > baseline.convergedSerial
  }
  return settledSession.length > 0
}

/**
 * Wait for an already-running reload before requesting another compile,
 * mirroring upstream `wait_for_existing_reload`. A compile this caller did not
 * start must never be mistaken for its own, and requesting during a reload only
 * queues work behind it.
 */
async function waitForExistingReload(target, context) {
  const first = await tryReadReloadState(target)
  if (!first || (first.is_compiling !== true && first.is_updating !== true)) {
    return { observed: false, compileConverged: false }
  }
  context.onPhase('Waiting for the reload already in progress')
  const before = await fetchReloadBaseline(target)
  const settled = await waitUntilIdle(target, context, EXISTING_RELOAD_TIMEOUT_MS)
  if (!settled) {
    throw await convergenceTimeout(target, {
      reason: 'an existing reload did not finish',
      elapsedMs: EXISTING_RELOAD_TIMEOUT_MS,
      budgetMs: EXISTING_RELOAD_TIMEOUT_MS,
    })
  }
  const after = await fetchReloadBaseline(target)
  return {
    observed: true,
    compileConverged: Boolean(before && after && followUpCompileConverged(before, { session_id: after.sessionId, converged_serial: after.convergedSerial })),
  }
}

async function tryReadReloadState(target) {
  try {
    return await readReloadState(target, { timeoutMs: POLL_TIMEOUT_MS })
  } catch {
    return null
  }
}

/** Wait until Unity is neither compiling nor importing (two consecutive idle reads). */
async function waitUntilIdle(target, context, maxMs) {
  const started = Date.now()
  let idleReads = 0
  while (Date.now() - started < maxMs && Date.now() < context.hardDeadline) {
    let state
    try {
      state = await readReloadState(target, {
        timeoutMs: POLL_TIMEOUT_MS,
        deadline: Math.min(context.hardDeadline, Date.now() + POLL_TIMEOUT_MS * 2),
      })
    } catch {
      idleReads = 0
      await context.busy.checkPeriodically(target)
      await sleep(SETTLE_POLL_MS, context.signal)
      continue
    }
    if (state.is_compiling === true || state.is_updating === true) {
      idleReads = 0
    } else if (++idleReads >= SETTLE_IDLE_READS) {
      return state
    }
    await sleep(SETTLE_POLL_MS, context.signal)
  }
  return null
}

/**
 * Phase 1: ask for the compile and classify the acknowledgement exactly like
 * upstream `classify_recompile_start_response`.
 *
 * @returns {Promise<{kind:'started'|'unconfirmed'|'reload_boundary'|'not_sent'|'in_progress'|'error', operationId?:string, error?:string}>}
 */
async function requestStart(target, request, { startTimeoutMs, onPhase }) {
  let first
  try {
    first = await getClient(target)
  } catch (error) {
    // The connection died while the (re)load started; the register still knows.
    if (isTransportFailure(error) || isRequestTimeout(error)) return { kind: 'unconfirmed' }
    throw error
  }

  let response
  try {
    response = await first.request('request_recompile', request, { timeoutMs: startTimeoutMs })
  } catch (error) {
    if (isRequestTimeout(error)) {
      // Upstream gives up after RECOMPILE_START_CONFIRM_TIMEOUT and reconciles
      // the persisted register instead of failing: the reply is queued behind
      // the very work it asked for.
      onPhase('Start acknowledgement not observed; reconciling the persisted compile state')
      return { kind: 'unconfirmed' }
    }
    if (isTransportFailure(error)) return { kind: 'unconfirmed' }
    if (isTransientBrokerError(error?.code ?? error?.message)) return { kind: 'reload_boundary' }
    throw error
  }

  if (response.ok) {
    const message = String(response.message ?? '').trim()
    if (message === 'recompile_started') return { kind: 'started' }
    throw new LocusError(`Unity 没有开始编译。启动确认返回了意外状态：${message || '<empty>'}`)
  }

  const error = String(response.error ?? 'Unity 没有开始编译。启动确认失败。').trim()
  if (isTransientBrokerError(error)) return { kind: 'reload_boundary' }
  if (isBusyError(error)) return { kind: 'not_sent' }
  const inProgress = adoptedOperationId(error)
  if (inProgress) return { kind: 'in_progress', operationId: inProgress }
  if (error.startsWith('recompile_in_progress') || error.includes('重编译请求正在进行中')) {
    return { kind: 'in_progress', operationId: undefined }
  }
  throw new LocusError(error)
}

/**
 * After a `native_main_thread_unresponsive` rejection: wait until the editor
 * loop pumps again (or waiting stops being reasonable), then let the caller
 * resend the request. Mirrors upstream `wait_for_editor_loop`.
 */
async function waitForEditorLoop(target, context) {
  for (;;) {
    if (Date.now() >= context.hardDeadline) {
      throw await convergenceTimeout(target, {
        reason: 'the editor loop did not resume before the total time budget ran out',
        elapsedMs: Date.now() - context.startedAt,
        budgetMs: context.totalTimeoutMs,
      })
    }
    await sleep(BUSY_RECHECK_MS, context.signal)
    if (!(await context.busy.check(target))) return
  }
}

/**
 * Phase 2: poll one operation's register until it is terminal, mirroring
 * upstream `poll_recompile_outcome`.
 *
 * @returns {Promise<{status:'ok'|'not_needed'|'error'|'superseded', message:string}>}
 */
async function pollOutcome(target, operationId, context, { adopting = false, disconnected = false } = {}) {
  let mismatches = 0
  let last = 'starting'
  let bridgeDown = disconnected

  while (Date.now() < context.hardDeadline) {
    // Without health evidence, "no usable answer" is the only signal that the
    // editor is not making progress; bound it by the same 180s budget.
    if (
      !context.busy.healthAvailable &&
      Date.now() - context.busy.lastAnswerAt >= context.unresponsiveBudgetMs
    ) {
      throw await convergenceTimeout(target, {
        reason: 'no usable answer from the compile register',
        last,
        activeId: operationId,
        elapsedMs: Date.now() - context.busy.lastAnswerAt,
        budgetMs: context.unresponsiveBudgetMs,
      })
    }
    if (bridgeDown) {
      await sleep(POLL_INTERVAL_MS, context.signal)
      let pinged = false
      try {
        const client = await getClient(target, { deadline: context.hardDeadline })
        const ping = await client.request('ping', '', { timeoutMs: POLL_TIMEOUT_MS })
        pinged = ping?.ok === true
      } catch {
        pinged = false
      }
      if (!pinged) {
        await context.busy.checkPeriodically(target)
        continue
      }
      context.onPhase('Unity reconnected after domain reload')
      bridgeDown = false
    }

    await sleep(POLL_INTERVAL_MS, context.signal)
    if (Date.now() >= context.hardDeadline) break
    const remaining = context.hardDeadline - Date.now()

    let reply
    try {
      const client = await getClient(target, { deadline: context.hardDeadline })
      reply = await client.request('get_compile_result', operationId, {
        timeoutMs: Math.max(1_000, Math.min(POLL_TIMEOUT_MS, remaining)),
      })
    } catch (error) {
      if (isRequestTimeout(error)) {
        // The broker accepted the read and may still run it on the main thread;
        // the register is idempotent, so keep the pipe and retry.
        await context.busy.checkPeriodically(target)
        continue
      }
      bridgeDown = true
      context.onPhase('Unity bridge lost; reconnecting before re-checking the persisted result')
      await sleep(POLL_INTERVAL_MS, context.signal)
      continue
    }

    if (reply.ok) {
      context.busy.lastAnswerAt = Date.now()
      mismatches = 0
      const value = String(reply.message ?? '').trim()
      if (PENDING.has(value)) {
        if (value !== last) context.onPhase(`Compiling (${value})`)
        last = value
        await context.busy.checkPeriodically(target)
        continue
      }
      if (value === 'ok') return { status: 'ok', message: value }
      if (value === 'not_needed') return { status: 'not_needed', message: value }
      return { status: 'error', message: `unexpected compile result: ${value}` }
    }

    const error = String(reply.error ?? '').trim()
    if (error === MISMATCH) {
      context.busy.lastAnswerAt = Date.now()
      if (adopting) {
        return { status: 'error', message: 'the adopted recompile was replaced by another request' }
      }
      mismatches += 1
      if (mismatches >= OPERATION_MISMATCH_LIMIT) {
        return {
          status: 'superseded',
          message: `Unity's compile register belongs to another request; operation ${operationId} was replaced before it reported a result.`,
        }
      }
      continue
    }
    if (isBusyError(error)) {
      context.onPhase('Editor busy; still waiting for the compile result')
      context.busy.lastAnswerAt = Date.now()
      if (await context.busy.check(target)) await sleep(BUSY_RECHECK_MS, context.signal)
      continue
    }
    if (isTransientBrokerError(error)) {
      // Between domains: no answer about the compile yet, so the silent clock
      // keeps running (only a positive health verdict can reset it). Like a
      // `starting` read, it clears the mismatch run.
      mismatches = 0
      await context.busy.checkPeriodically(target)
      continue
    }
    // Unity's terminal error for the operation (compile errors included).
    return { status: 'error', message: error }
  }

  throw await convergenceTimeout(target, {
    reason: 'the total time budget ran out',
    last,
    activeId: operationId,
    elapsedMs: Date.now() - context.startedAt,
    budgetMs: context.totalTimeoutMs,
  })
}

/**
 * After `not_needed`, wait until Unity is neither compiling nor importing
 * (upstream `settle_after_not_needed`). Returns the settled reload state, or
 * null when the settle window ran out or the state cannot be read.
 */
async function settleAfterNotNeeded(target, context) {
  const settled = await waitUntilIdle(target, context, SETTLE_TIMEOUT_MS)
  if (!settled) {
    context.onPhase('Unity kept compiling or importing after a no-op recompile; reporting the verdict as is')
  }
  return settled
}

/**
 * Run one recompile to convergence.
 *
 * @param opts.projectRoot  Unity project root (or `pipe`)
 * @param opts.pipe         explicit pipe
 * @param opts.operationId  caller-supplied id for the first request (defaults to a fresh one)
 * @param opts.syncMode     'none' | 'targeted' | 'full'
 * @param opts.paths        changed project-relative asset paths
 * @param opts.reason       free-form reason logged by Unity
 * @param opts.signal       abort → stop polling (the compile itself continues)
 * @param opts.onPhase      progress callback (label)
 * @param opts.startTimeoutMs       how long to wait for the start acknowledgement
 * @param opts.convergeTimeoutMs    total ceiling for the whole operation (300s)
 * @param opts.unresponsiveBudgetMs continuous main-thread stall budget (180s)
 * @param opts.waitForTrailingCompile settle after `not_needed` (default true)
 * @returns {{ operationId, status, message, startedAt, elapsedMs, adopted, adoptedOperations,
 *   followUpCompile?: boolean, trailing?: object }}
 */
export async function recompile(target, options = {}) {
  const {
    syncMode = 'none',
    paths = [],
    reason = '',
    operationId,
    signal,
    onPhase = () => {},
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    convergeTimeoutMs = DEFAULT_CONVERGE_TIMEOUT_MS,
    // Back-compat with the previous option name; same meaning (silent budget).
    progressTimeoutMs,
    unresponsiveBudgetMs = progressTimeoutMs ?? DEFAULT_UNRESPONSIVE_BUDGET_MS,
    waitForTrailingCompile = true,
  } = options

  const changed = normalizeChangedPaths(paths, target.projectRoot ?? options.projectRoot)
  const startedAt = Date.now()
  const hardDeadline = startedAt + convergeTimeoutMs
  const context = {
    hardDeadline,
    startedAt,
    totalTimeoutMs: convergeTimeoutMs,
    unresponsiveBudgetMs,
    signal,
    onPhase,
    busy: new EditorBusyTracker({ budgetMs: unresponsiveBudgetMs, signal }),
  }
  const adoptedOperations = []
  let requestId = operationId ?? newOperationId()
  let adopted = false
  let outcome = null
  let followUpCompile = false

  // Nothing may be requested while a reload this caller did not start is still
  // running: the ack would be queued behind it and the epoch would be wrong.
  // Upstream still requests afterwards; the observation only changes the
  // wording of a `not_needed` verdict (`already_converged`).
  const existingReload = await waitForExistingReload(target, context)

  for (;;) {
    if (Date.now() >= hardDeadline) {
      throw await convergenceTimeout(target, {
        reason: 'the total time budget ran out before the request was sent',
        elapsedMs: Date.now() - startedAt,
        budgetMs: convergeTimeoutMs,
      })
    }

    // A compile that converges after a no-op verdict can be recognized by its
    // advanced convergence serial; read it before the request.
    const baseline = await fetchReloadBaseline(target)
    const request = recompilePayload({ syncMode, paths: changed, reason, operationId: requestId })

    onPhase(adopted ? 'Requesting this compile now that the adopted one finished' : 'Requesting recompile')
    const ack = await requestStart(target, request, {
      startTimeoutMs: Math.min(startTimeoutMs, hardDeadline - Date.now()),
      onPhase,
    })

    if (ack.kind === 'not_sent') {
      // The broker refused because Unity's main thread was away from the editor
      // loop; the request never reached Unity, so resend once it pumps.
      onPhase('Unity main thread is away; waiting for the editor loop before resending')
      await waitForEditorLoop(target, context)
      continue
    }

    if (ack.kind === 'in_progress') {
      if (adopted) {
        throw new LocusError(
          'Unity recompile status: status=recompile_in_progress; Unity still reports another recompile in progress ' +
            'after this request waited for it. Retry `unity_recompile` once the other compile finishes.',
        )
      }
      adopted = true
      adoptedOperations.push(ack.operationId ?? '')
      onPhase(`Adopting in-flight compile ${ack.operationId ?? '(operation id not reported)'}`)
      // The outcome belongs to the other request; this one still compiles
      // afterwards so the CURRENT sources are what loads.
      await pollOutcome(target, ack.operationId ?? '', context, { adopting: true })
      requestId = operationId ?? newOperationId()
      continue
    }

    outcome = await pollOutcome(target, requestId, context, {
      adopting: false,
      disconnected: ack.kind === 'reload_boundary',
    })

    if (outcome.status === 'not_needed' && waitForTrailingCompile) {
      const settled = await settleAfterNotNeeded(target, context)
      if (followUpCompileConverged(baseline, settled)) {
        // The requested compile was a no-op, but a follow-up compile rebuilt
        // and loaded assemblies: that IS the convergence the caller wanted.
        followUpCompile = true
        outcome = { status: 'ok', message: 'a follow-up compile rebuilt and loaded the assemblies' }
      } else if (existingReload.observed && existingReload.compileConverged) {
        outcome = {
          ...outcome,
          message:
            'the reload already in progress converged the project; another compile was unnecessary',
          alreadyConverged: true,
        }
      }
    }
    break
  }

  return {
    operationId: requestId,
    status: outcome.status,
    message: outcome.message,
    startedAt,
    elapsedMs: Date.now() - startedAt,
    adopted: adoptedOperations.length > 0,
    adoptedOperations,
    ...(followUpCompile ? { followUpCompile: true } : {}),
    ...(outcome.alreadyConverged ? { alreadyConverged: true } : {}),
  }
}

function newOperationId() {
  return `dsh-${randomUUID()}`
}

/** One `get_reload_state` sample (domain generation / convergence serial). */
export async function readReloadState(target, options = {}) {
  const client = await getClient(target, options.deadline ? { deadline: options.deadline } : undefined)
  const envelope = await client.call('get_reload_state', '', { timeoutMs: options.timeoutMs ?? 30_000 })
  try {
    return JSON.parse(envelope.message || '{}')
  } catch (error) {
    throw new Error(`get_reload_state returned invalid JSON: ${error.message}`)
  }
}

export {
  POLL_INTERVAL_MS,
  DEFAULT_CONVERGE_TIMEOUT_MS,
  DEFAULT_UNRESPONSIVE_BUDGET_MS,
  SETTLE_TIMEOUT_MS,
  SETTLE_IDLE_READS,
}
