// Editor semantic state: the fusion layer this plugin can afford.
//
// Upstream Locus fuses the editor state out of process
// (`Locus/src-tauri/src/unity_bridge/state_probe.rs`): a native stack/CPU probe,
// a process probe and the managed pipe, sampled by a background observer. A DSH
// plugin lives inside the harness process and cannot suspend the editor's main
// thread, so this module takes the subset of that state model the plugin's
// evidence can actually support and says so per field:
//
//   * `dsh_health`            — native broker snapshot: heartbeat age, CPU,
//                               liveness, managed state, last editor status and
//                               the domain generation (health.js).
//   * `get_reload_state`      — the payload's own compile/import lifecycle plus
//                               the domain generation and convergence serial
//                               (recompile.js).
//   * `status`                — the canonical pipe answer (`editing|scene…`).
//   * `dsh_main_thread_stack` — optional; only when the caller already captured
//                               it or asks for `captureStack`.
//
// The upstream `SemanticState` fields this module cannot produce are left out
// instead of defaulted: there is no `quiescentForMs` here (the broker reports a
// heartbeat age, not main-thread CPU quiescence), no native reload sub-phase
// (only the payload's `compiling`/`importing`), and no `statePlane` /
// `editorLog` / hang timeline. `source` and `confidence` name the tier behind
// each verdict, and `previous` lets a short observation gap fall back to the
// last known editor mode rather than inventing one.
//
// The upstream phase vocabulary is kept as-is: `compiling` and `importing` are
// not top-level phases there (a compile/import is `reloading`), so they are
// reported as the finer `reloadPhase` and `domain.phase` instead.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { getClient } from './client-pool.js'
import { BUSY_CPU_PERCENT, MAIN_THREAD_STACK_REQUEST, UNRESPONSIVE_AFTER_MS, editorHealth } from './health.js'
import { parseStatusMessage } from './protocol.js'
import { readReloadState } from './recompile.js'

/** Upstream `LAST_KNOWN_EDITOR_MODE_MAX_STALE_MS`. */
export const LAST_KNOWN_EDITOR_MODE_MAX_STALE_MS = 5 * 60_000

/** Upstream `LAST_KNOWN_EDITOR_MODE_MEDIUM_CONFIDENCE_MS`. */
const LAST_KNOWN_EDITOR_MODE_MEDIUM_CONFIDENCE_MS = 60_000

/** Upstream `MAIN_THREAD_DELAYED_MS`: a heartbeat older than this is not fresh. */
const MAIN_THREAD_DELAYED_MS = 10_000

/** Bounds one `status` read; `unity_status` must not sit on a stuck pipe. */
const STATUS_TIMEOUT_MS = 5_000

/** Same bound as the private `STACK_TIMEOUT_MS` in health.js. */
const STACK_TIMEOUT_MS = 20_000

/** Editor modes upstream's `ObservedEditorMode.value` can hold. */
const EDITOR_MODES = new Set(['editing', 'playing', 'paused'])

/**
 * Compose the plugin's editor evidence into a `SemanticState`-shaped object.
 *
 * Every evidence source is optional and independently degradeable. Production
 * callers pass nothing but `target`; tests (and the `unity_status` path, which
 * already has a health snapshot in hand) inject the sources they measured.
 *
 * @param {{projectRoot?: string|null, pipe?: string}} target
 * @param {object} [options]
 * @param {object|null} [options.previous]       the previous composed state
 * @param {object|null} [options.stack]          a `dsh_main_thread_stack` diagnosis
 * @param {object|null} [options.health]         a composed `editorHealth` snapshot
 *                                               (`undefined` reads it, `null` marks it unavailable)
 * @param {object|null} [options.reloadState]    a `get_reload_state` answer
 * @param {string|object|null} [options.status]  a `status` message or a read
 *                                               result (`{connected, status, latencyMs, error}`)
 * @param {Function} [options.getClient]         client resolver (client-pool's `getClient`)
 * @param {boolean} [options.captureStack]       capture `dsh_main_thread_stack` when the
 *                                               editor looks unresponsive (default false)
 * @returns {Promise<object>} the composed editor state
 */
export async function composeEditorState(target, options = {}) {
  const { previous = null, stack = null, captureStack = false, reloadProbe = null } = options
  const connect = typeof options.getClient === 'function' ? options.getClient : getClient
  const checkedAtMs = Date.now()

  const [health, reload, status] = await Promise.all([
    resolveHealth(target, options, connect),
    resolveReload(target, options),
    resolveStatus(target, options, connect),
  ])

  // A stack capture freezes the main thread for one bulk read, so it only
  // happens when the caller asks for it and the editor actually looks wedged.
  const diagnosis = stack ?? (captureStack && health?.responsive === false ? await requestStack(target, connect) : null)

  const processGone = isProcessGone(health)
  const editorInstance = editorInstancePresent(target?.projectRoot)
  // A gone process has no editor mode: its last snapshot must not keep
  // reporting `editing` for an editor that is no longer there.
  const editorMode = processGone
    ? { value: 'unknown', source: 'unknown', confidence: 'low', staleMs: null, detail: 'the editor process is gone' }
    : selectEditorMode({ health, status, previous, checkedAtMs })
  const fused = fuse({ health, reload, stack: diagnosis, editorMode, editorInstance, processGone })
  const domain = await refineReloadSubPhase(buildDomain({ health, reload, processGone }), reloadProbe)
  const mainThread = buildMainThread({
    health,
    stack: diagnosis,
    phase: fused.phase,
    processGone,
    reloadBusy: isReloadBusy(reload),
  })
  const channel = buildChannel(status)
  const processRunning = processRunningOf({ health, processGone, status, reload })
  const pipeConnected = channel.controlPipe === 'connected' || reload !== null
  const safety = buildSafety({ phase: fused.phase, domain, editorMode, mainThread, processRunning, pipeConnected })

  return {
    phase: fused.phase,
    reloadPhase: fused.reloadPhase,
    editorMode,
    domain,
    mainThread,
    channel,
    safety,
    detail: fused.detail ?? null,
    source: fused.source,
    confidence: fused.confidence,
    transient: fused.phase === 'starting' || fused.phase === 'reloading',
    checkedAtMs,
  }
}

// ─────────────────────────────── evidence ───────────────────────────────

/** A health snapshot, or `null` when the broker cannot answer the probe. */
async function resolveHealth(target, options, connect) {
  if (Object.hasOwn(options, 'health')) return options.health ?? null
  try {
    // The caller may pass a stack separately; asking health for one here would
    // freeze the main thread without the caller knowing.
    return await editorHealth(target, { getClient: connect, captureStack: false })
  } catch {
    return null
  }
}

/** The payload's reload lifecycle, or `null` when it cannot be read. */
async function resolveReload(target, options) {
  if (Object.hasOwn(options, 'reloadState')) return normalizeReloadState(options.reloadState)
  try {
    return normalizeReloadState(await readReloadState(target, { timeoutMs: STATUS_TIMEOUT_MS }))
  } catch {
    return null
  }
}

/** The canonical pipe status message, with the round trip timing when measured. */
async function resolveStatus(target, options, connect) {
  if (Object.hasOwn(options, 'status')) return normalizeStatus(options.status)
  try {
    const client = await connect(target)
    const startedAt = Date.now()
    const envelope = await client.request('status', '', { timeoutMs: STATUS_TIMEOUT_MS })
    const latencyMs = Date.now() - startedAt
    if (envelope?.ok === true) {
      return { connected: true, ...parseStatusMessage(envelope.message), latencyMs, error: null }
    }
    return {
      connected: false,
      status: 'disconnected',
      scenes: [],
      latencyMs: null,
      error: stringField(envelope?.error) ?? 'the status request was rejected',
    }
  } catch (error) {
    return {
      connected: false,
      status: 'disconnected',
      scenes: [],
      latencyMs: null,
      error: stringField(error?.message) ?? 'the status request failed',
    }
  }
}

/**
 * Copy of health.js's private `requestStack`: the stack request is optional here
 * and must stay a missing-evidence answer, never a health failure.
 */
async function requestStack(target, connect) {
  try {
    const client = await connect(target)
    const frame = await client.request(MAIN_THREAD_STACK_REQUEST, '', { timeoutMs: STACK_TIMEOUT_MS })
    if (frame?.ok === false) {
      return { status: 'unavailable', summary: `the broker could not capture the stack (${frame.error})` }
    }
    return JSON.parse(typeof frame?.message === 'string' ? frame.message : '')
  } catch (error) {
    return { status: 'unavailable', summary: `the stack could not be captured (${error?.message ?? error})` }
  }
}

// ─────────────────────────────── fusion ───────────────────────────────

/**
 * Pick the semantic phase, priority-ordered like upstream `fuse`: lifecycle and
 * problems dominate activity, and the payload's direct compile/import evidence
 * dominates a heartbeat that a long compile legitimately stops.
 */
function fuse({ health, reload, stack, editorMode, editorInstance, processGone }) {
  if (processGone) {
    const crashed = editorInstance === true
    const detail = crashed
      ? 'the editor process is gone while Library/EditorInstance.json still exists, so it did not shut down cleanly'
      : editorInstance === null
        ? 'the editor process is gone; the project path is unknown, so a crash cannot be ruled out'
        : 'the editor process is gone and Library/EditorInstance.json is absent, so it shut down cleanly'
    return {
      phase: crashed ? 'crashed' : 'quit',
      reloadPhase: null,
      source: 'native_broker',
      confidence: editorInstance === null ? 'low' : 'high',
      detail,
    }
  }

  const managedState = stringField(healthField(health, 'managedState'))

  // The payload watches Unity's own compile/import flags, which is stronger
  // evidence than a stopped heartbeat: a long compile is not a hang.
  if (reload?.isCompiling === true) {
    return {
      phase: 'reloading',
      reloadPhase: 'compiling',
      source: 'payload',
      confidence: 'high',
      detail: 'Unity reports is_compiling: the assemblies are being rebuilt',
    }
  }
  if (reload?.isUpdating === true) {
    return {
      phase: 'reloading',
      reloadPhase: 'importing',
      source: 'payload',
      confidence: 'high',
      detail: 'Unity reports is_updating: the asset database is being refreshed',
    }
  }

  const heartbeatAgeMs = numberOrNull(healthField(health, 'heartbeatAgeMs'))
  // Upstream `main_thread_unresponsive` only applies while the managed side is
  // ready; a reloading/initializing domain stops the heartbeat on purpose.
  const reloadingDomain = managedState === 'reloading' || managedState === 'initializing'
  if (health?.responsive === false && !reloadingDomain) {
    const seconds = heartbeatAgeMs === null ? null : Math.round(heartbeatAgeMs / 1000)
    const stuckAt =
      typeof stack?.location === 'string' && stack.location !== '' ? `; stuck at ${stack.location}` : ''
    const measured = numberOrNull(health.cpuPercent) !== null
    return {
      phase: 'unresponsive',
      reloadPhase: null,
      source: 'native_broker',
      confidence: measured ? 'high' : 'medium',
      detail:
        seconds === null
          ? `the Unity main thread has not heartbeat yet${stuckAt}`
          : `the Unity main thread stopped heart-beating ${seconds}s ago${stuckAt}`,
    }
  }

  if (managedState === 'reloading') {
    return {
      phase: 'reloading',
      reloadPhase: 'reloading',
      source: 'native_broker',
      confidence: 'high',
      detail: 'the managed domain is reloading',
    }
  }
  if (managedState === 'quitting') {
    return {
      phase: 'quit',
      reloadPhase: null,
      source: 'native_broker',
      confidence: 'high',
      detail: 'the managed editor domain is shutting down',
    }
  }
  if (managedState === 'initializing') {
    return {
      phase: 'starting',
      reloadPhase: null,
      source: 'native_broker',
      confidence: 'medium',
      detail: 'the managed editor domain is still initializing',
    }
  }

  const modePhase = phaseFromEditorMode(editorMode.value)
  if (modePhase !== 'unknown') {
    return {
      phase: modePhase,
      reloadPhase: null,
      source: editorMode.source,
      confidence: editorMode.confidence,
      detail: editorMode.detail ?? null,
    }
  }

  return {
    phase: 'unknown',
    reloadPhase: null,
    source: 'inference',
    confidence: 'low',
    detail: reload
      ? 'the payload reports an idle compile loop, but no editor mode was reported'
      : 'no editor evidence was available',
  }
}

/**
 * Editor mode, strongest source first: a fresh broker snapshot, then the pipe
 * answer, then the last known mode from `previous`.
 */
function selectEditorMode({ health, status, previous, checkedAtMs }) {
  const broker = brokerEditorMode(health)
  if (broker) return broker

  if (status?.connected === true) {
    const value = editorModeValue(status.status)
    if (value !== 'unknown') {
      return { value, source: 'pipe', confidence: 'high', staleMs: null, detail: null }
    }
  }

  const lastKnown = lastKnownEditorMode(previous, checkedAtMs)
  if (lastKnown) return lastKnown

  return { value: 'unknown', source: 'unknown', confidence: 'low', staleMs: null, detail: null }
}

/** The broker's last observed editor status, trusted only while its heartbeat is fresh. */
function brokerEditorMode(health) {
  if (!health || typeof health !== 'object') return null
  if (stringField(healthField(health, 'managedState')) !== 'ready') return null
  const editorStatus = stringField(healthField(health, 'editorStatus'))
  if (editorStatus === null) return null
  const value = editorModeValue(parseStatusMessage(editorStatus).status)
  if (value === 'unknown') return null

  const age = numberOrNull(healthField(health, 'heartbeatAgeMs'))
  const fresh = age !== null && age < MAIN_THREAD_DELAYED_MS
  return {
    value,
    source: fresh ? 'native_broker' : 'last_known',
    confidence: fresh ? 'high' : 'low',
    staleMs: age,
    detail: fresh ? null : 'last reported editor mode; the main thread has not confirmed availability',
  }
}

/** A previously observed editor mode, while it is still recent enough to name. */
function lastKnownEditorMode(previous, checkedAtMs) {
  if (!previous || typeof previous !== 'object') return null
  const value = previous.editorMode && typeof previous.editorMode === 'object' ? previous.editorMode.value : null
  if (!EDITOR_MODES.has(value)) return null

  const observedAtMs = numberOrNull(previous.checkedAtMs)
  if (observedAtMs === null) return null
  const staleMs = Math.max(0, checkedAtMs - observedAtMs)
  if (staleMs > LAST_KNOWN_EDITOR_MODE_MAX_STALE_MS) return null

  return {
    value,
    source: 'last_known',
    confidence: staleMs <= LAST_KNOWN_EDITOR_MODE_MEDIUM_CONFIDENCE_MS ? 'medium' : 'low',
    staleMs,
    detail: `last known editor mode, observed ${Math.round(staleMs / 1000)}s ago`,
  }
}

/** Upstream `editor_mode_from_status`: the pipe speaks `playing_paused`, the mode says `paused`. */
function editorModeValue(status) {
  if (status === 'editing') return 'editing'
  if (status === 'playing') return 'playing'
  if (status === 'playing_paused' || status === 'paused') return 'paused'
  return 'unknown'
}

/** Upstream `phase_from_editor_mode`. */
function phaseFromEditorMode(value) {
  if (value === 'playing') return 'playing'
  if (value === 'paused') return 'paused'
  if (value === 'editing') return 'editing'
  return 'unknown'
}

// ─────────────────────────────── blocks ───────────────────────────────

/**
 * The managed-domain block. `phase` follows upstream (`none` / `reloading` /
 * `unknown`) plus the payload's finer `compiling` / `importing`, which upstream
 * only knows as a reload. The generation and serial are only reported when a
 * source actually gave them.
 */
/**
 * Upgrade the coarse compile/import/reload phase with the out-of-process reload
 * sub-phase when the caller provides a probe (upstream state probe tier T1,
 * `state_probe.rs`). Only a probe that actually names a sub-phase wins:
 * `in_engine`/`not_reloading`/`unknown` is missing evidence and must not
 * overwrite the payload-derived phase.
 */
async function refineReloadSubPhase(domain, reloadProbe) {
  if (typeof reloadProbe !== 'function') return domain
  if (domain.phase !== 'compiling' && domain.phase !== 'importing' && domain.phase !== 'reloading') return domain
  try {
    const probe = await reloadProbe()
    const phase = typeof probe?.phase === 'string' ? probe.phase : null
    if (phase && phase !== 'in_engine' && phase !== 'not_reloading' && phase !== 'unknown') {
      return { ...domain, reloadSubPhase: phase, confidence: 'high' }
    }
  } catch {
    // A probe failure is missing evidence, not a state change.
  }
  return domain
}

function buildDomain({ health, reload, processGone }) {
  const healthGeneration = generationOf(healthField(health, 'domainGeneration'))
  const managedState = stringField(healthField(health, 'managedState'))

  if (processGone) {
    // A gone process has no domain left to describe.
    return {
      phase: 'none',
      reloadSubPhase: null,
      generation: null,
      generationSource: null,
      convergedSerial: null,
      source: 'process',
      confidence: 'high',
    }
  }

  if (reload) {
    const compiling = reload.isCompiling === true
    const importing = reload.isUpdating === true
    return {
      phase: compiling ? 'compiling' : importing ? 'importing' : 'none',
      reloadSubPhase: compiling ? 'compiling' : importing ? 'importing' : null,
      generation: reload.generation ?? healthGeneration,
      generationSource: reload.generation !== null ? 'payload' : healthGeneration !== null ? 'native_broker' : null,
      convergedSerial: reload.convergedSerial,
      source: 'payload',
      confidence: 'high',
    }
  }

  if (managedState === 'reloading') {
    return {
      phase: 'reloading',
      reloadSubPhase: 'reloading',
      generation: healthGeneration,
      generationSource: healthGeneration !== null ? 'native_broker' : null,
      convergedSerial: null,
      source: 'native_broker',
      confidence: 'high',
    }
  }
  if (managedState === 'ready') {
    return {
      phase: 'none',
      reloadSubPhase: null,
      generation: healthGeneration,
      generationSource: healthGeneration !== null ? 'native_broker' : null,
      convergedSerial: null,
      source: 'native_broker',
      confidence: 'medium',
    }
  }

  return {
    phase: 'unknown',
    reloadSubPhase: null,
    generation: healthGeneration,
    generationSource: healthGeneration !== null ? 'native_broker' : null,
    convergedSerial: null,
    source: health ? 'native_broker' : 'unknown',
    confidence: 'low',
  }
}

/**
 * The main-thread block. `quiescentForMs` is always `null`: the broker reports a
 * heartbeat age (`heartbeatAgeMs`), not main-thread CPU quiescence, and filling
 * the upstream field with the wrong measurement would be a lie.
 */
function buildMainThread({ health, stack, phase, processGone, reloadBusy }) {
  const cpuPercent = numberOrNull(healthField(health, 'cpuPercent'))
  const heartbeatAgeMs = numberOrNull(healthField(health, 'heartbeatAgeMs'))
  const cpuActive = cpuPercent !== null && cpuPercent > 0
  const stackClass = stackClassOf({ stack, reloadBusy, phase })

  if (processGone) {
    return {
      state: 'unknown',
      cpuActive: false,
      quiescentForMs: null,
      stackClass: null,
      heartbeatAgeMs: null,
      source: 'native_broker',
      confidence: 'high',
    }
  }

  let state = 'unknown'
  if (phase === 'unresponsive') {
    if (stack?.status === 'complete' && stack.verdict === 'busy') state = 'unresponsive_busy'
    else if (stack?.status === 'complete' && stack.verdict === 'waiting') state = 'unresponsive_waiting'
    else if (cpuPercent === null) state = 'unresponsive'
    else state = cpuPercent >= BUSY_CPU_PERCENT ? 'unresponsive_busy' : 'unresponsive_waiting'
  } else if (heartbeatAgeMs !== null) {
    if (heartbeatAgeMs >= UNRESPONSIVE_AFTER_MS) state = 'unresponsive'
    else if (heartbeatAgeMs >= MAIN_THREAD_DELAYED_MS) state = 'stalled'
    else state = 'responsive'
  }

  let confidence = 'low'
  if (heartbeatAgeMs !== null) confidence = 'medium'
  if (heartbeatAgeMs !== null && cpuPercent !== null) confidence = 'high'

  return {
    state,
    cpuActive,
    quiescentForMs: null,
    stackClass,
    heartbeatAgeMs,
    source: health ? 'native_broker' : 'unknown',
    confidence,
  }
}

/**
 * Upstream `stack_class` values are `reload` / `unknown`; when a real stack
 * diagnosis is available its verdict is the more useful member of that set.
 */
function stackClassOf({ stack, reloadBusy, phase }) {
  if (reloadBusy) return 'reload'
  if (stack && stack.status === 'complete') {
    return stringField(stack.verdict) ?? 'unknown'
  }
  if (stack) return 'unknown'
  if (phase === 'unresponsive') return 'unknown'
  return null
}

/** The control-channel block, named after the upstream fields. */
function buildChannel(status) {
  if (!status) return { controlPipe: 'not_checked', latencyMs: null, lastError: null }
  if (status.connected === true) {
    return { controlPipe: 'connected', latencyMs: numberOrNull(status.latencyMs), lastError: null }
  }
  const error = stringField(status.error)
  return {
    controlPipe: /timed?[ _-]?out|timeout/i.test(String(error ?? '')) ? 'timeout' : 'disconnected',
    latencyMs: null,
    lastError: error,
  }
}

// ─────────────────────────────── safety ───────────────────────────────

/**
 * Upstream `safety_for_state`: only claim the Unity API is callable when every
 * precondition was observed, and say what to do instead when it is not.
 */
function buildSafety({ phase, domain, editorMode, mainThread, processRunning, pipeConnected }) {
  const domainReady = domain.phase === 'none'
  const mainThreadUsable = !(
    mainThread.state === 'hung' ||
    mainThread.state === 'stalled' ||
    mainThread.state.startsWith('unresponsive')
  )
  const canCallUnityApi = processRunning === true && pipeConnected === true && domainReady && mainThreadUsable
  const canModifyAssetsSafely = canCallUnityApi && editorMode.value === 'editing'

  let recommendedAction = 'proceed'
  if (domain.phase === 'reloading' || domain.phase === 'compiling' || domain.phase === 'importing') {
    recommendedAction = 'wait_reload'
  } else if (phase === 'unresponsive') {
    recommendedAction = 'diagnose_hang'
  } else if (!mainThreadUsable) {
    recommendedAction = 'avoid_unity_api'
  } else if (pipeConnected !== true && processRunning === true) {
    recommendedAction = 'avoid_unity_api'
  } else if (pipeConnected !== true) {
    recommendedAction = 'reconnect_control_pipe'
  }

  return { canCallUnityApi, canModifyAssetsSafely, recommendedAction }
}

// ─────────────────────────────── helpers ───────────────────────────────

/** The editor process is gone: the broker's liveness tier said so explicitly. */
function isProcessGone(health) {
  const liveness = health && typeof health === 'object' ? health.liveness : null
  return liveness?.state === 'gone' || liveness?.zombie === true
}

/** Whether the payload reports a compile/import in flight. */
function isReloadBusy(reload) {
  return reload !== null && (reload.isCompiling === true || reload.isUpdating === true)
}

/** Whether a running editor process was observed, or `null` when it is unknown. */
function processRunningOf({ health, processGone, status, reload }) {
  if (processGone) return false
  if (health?.liveness?.state === 'alive' && health?.liveness?.zombie !== true) return true
  // A pipe answer proves the editor is running even when the liveness tier is
  // unavailable; a `get_reload_state` answer proves the managed side is up.
  if (status?.connected === true || reload !== null) return true
  return null
}

/**
 * `Library/EditorInstance.json` distinguishes a clean shutdown from a crash once
 * the process is gone (upstream `editor_instance_present`). `null` means the
 * project path is unknown, so the difference cannot be observed.
 */
function editorInstancePresent(projectRoot) {
  if (typeof projectRoot !== 'string' || projectRoot.trim() === '') return null
  try {
    return existsSync(join(projectRoot, 'Library', 'EditorInstance.json'))
  } catch {
    return null
  }
}

/** Read a field from the composed health snapshot or its `stateProbe` block. */
function healthField(health, name) {
  if (!health || typeof health !== 'object') return undefined
  const value = health[name]
  if (value !== undefined && value !== null) return value
  return health.stateProbe && typeof health.stateProbe === 'object' ? health.stateProbe[name] : undefined
}

/** Accept the payload's snake_case answer and camelCase fixtures alike. */
function normalizeReloadState(raw) {
  if (!raw || typeof raw !== 'object') return null
  const isCompiling =
    typeof raw.is_compiling === 'boolean' ? raw.is_compiling : typeof raw.isCompiling === 'boolean' ? raw.isCompiling : null
  const isUpdating =
    typeof raw.is_updating === 'boolean' ? raw.is_updating : typeof raw.isUpdating === 'boolean' ? raw.isUpdating : null
  // Without either flag there is no idle answer: "no fields" is not "not busy".
  if (isCompiling === null && isUpdating === null) return null

  return {
    isCompiling: isCompiling === true,
    isUpdating: isUpdating === true,
    generation: generationOf(raw.domain_generation ?? raw.domainGeneration),
    convergedSerial: numberOrNull(raw.converged_serial) ?? numberOrNull(raw.convergedSerial),
  }
}

/** Normalize an injected `status` answer (a message string or a read result). */
function normalizeStatus(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    return { connected: true, ...parseStatusMessage(value), latencyMs: null, error: null }
  }
  if (typeof value !== 'object') {
    return {
      connected: false,
      status: 'disconnected',
      scenes: [],
      latencyMs: null,
      error: `unexpected status answer: ${String(value)}`,
    }
  }

  const latencyMs = numberOrNull(value.latencyMs)
  if (value.connected === false) {
    return {
      connected: false,
      status: 'disconnected',
      scenes: [],
      latencyMs,
      error: stringField(value.error),
    }
  }
  if (typeof value.status === 'string') {
    const parsed = parseStatusMessage(value.status)
    return {
      connected: parsed.status !== 'disconnected',
      ...parsed,
      latencyMs,
      error: stringField(value.error),
    }
  }
  return {
    connected: value.connected === true,
    status: 'unknown',
    scenes: [],
    latencyMs,
    error: stringField(value.error),
  }
}

function generationOf(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function stringField(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}
