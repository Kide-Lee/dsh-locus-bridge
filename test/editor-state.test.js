// Editor semantic state: the fusion layer over the plugin's own evidence.
//
// The fixtures are the exact shapes the plugin already produces, so these tests
// need no Unity editor: `health` is a composed `editorHealth` snapshot, `reload`
// is a `get_reload_state` answer, `status` is a `status` message and `stack` is a
// `dsh_main_thread_stack` diagnosis. The last test runs the status read through
// `test/fake-broker.js`, which is the only wiring that needs a transport.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { composeEditorState } from '../src/editor-state.js'
import { LocusClient } from '../src/locus-client.js'
import { startFakeBroker } from './fake-broker.js'

const ROOT = mkdtempSync(join(tmpdir(), 'locus-editor-state-test-'))
const PROJECT = join(ROOT, 'project')
mkdirSync(PROJECT, { recursive: true })
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }))

const TARGET = { projectRoot: PROJECT, pipe: 'fake' }

/** A composed `editorHealth` snapshot, shaped like the real one. */
function healthState({
  responsive = true,
  heartbeatAgeMs = 40,
  cpuPercent = 3.5,
  liveness = { supported: true, state: 'alive', zombie: false },
  managedState = 'ready',
  editorStatus = 'editing|Assets/Scenes/Main.unity',
  domainGeneration = 7,
} = {}) {
  return {
    supported: true,
    responsive,
    heartbeatAgeMs,
    cpuPercent,
    liveness,
    diagnosis: 'fixture',
    stateProbe: {
      supported: true,
      tiers: {
        t2: { supported: cpuPercent !== null },
        t3: { supported: true, state: liveness.state, zombie: liveness.zombie },
      },
      pid: 4242,
      managedState,
      editorStatus,
      domainGeneration,
      heartbeatAgeMs,
      cpuPercent,
      liveness,
    },
  }
}

/** A `get_reload_state` answer: the payload's snake_case wire shape. */
function reloadState(overrides = {}) {
  return {
    session_id: 'session',
    domain_generation: 'gen-a',
    converged_serial: 3,
    is_compiling: false,
    is_updating: false,
    ...overrides,
  }
}

/** A `dsh_main_thread_stack` diagnosis. */
function stackDiagnosis(overrides = {}) {
  return {
    status: 'complete',
    process_id: 4242,
    main_thread_id: 4300,
    captured_at_ms: 1_700_000_000_000,
    heartbeat_age_ms: 45_000,
    verdict: 'busy',
    cpu_percent: 97,
    location: 'Game.Player.Tick()',
    location_reason: 'user_code',
    summary: 'Stuck at Game.Player.Tick(): the main thread is busy executing code (main-thread CPU 97%).',
    frames: [],
    notes: [],
    ...overrides,
  }
}

/**
 * Compose from injected evidence only. Every source is passed explicitly, which
 * also keeps the tests off the real pipe: `null` means "measured and
 * unavailable", so nothing falls back to an IO call.
 */
function compose(evidence = {}, target = TARGET) {
  return composeEditorState(target, {
    health: evidence.health ?? null,
    reloadState: evidence.reloadState ?? null,
    status: evidence.status ?? null,
    stack: evidence.stack,
    previous: evidence.previous,
  })
}

// ─────────────────────────────── phases ───────────────────────────────

test('an idle editing editor composes as editing with the payload domain once', async () => {
  const state = await compose({
    health: healthState(),
    reloadState: reloadState(),
    status: 'editing|Assets/Scenes/Main.unity',
  })

  assert.equal(state.phase, 'editing')
  assert.equal(state.reloadPhase, null)
  assert.equal(state.editorMode.value, 'editing')
  assert.equal(state.editorMode.source, 'native_broker')
  assert.equal(state.editorMode.confidence, 'high')
  assert.equal(state.domain.phase, 'none')
  assert.equal(state.domain.generation, 'gen-a')
  assert.equal(state.domain.generationSource, 'payload')
  assert.equal(state.domain.convergedSerial, 3)
  assert.equal(state.domain.source, 'payload')
  assert.equal(state.domain.confidence, 'high')
  assert.equal(state.mainThread.state, 'responsive')
  assert.equal(state.mainThread.cpuActive, true)
  assert.equal(state.mainThread.quiescentForMs, null, 'the broker reports heartbeat age, not quiescence')
  assert.equal(state.mainThread.heartbeatAgeMs, 40)
  assert.equal(state.channel.controlPipe, 'connected')
  assert.equal(state.safety.canCallUnityApi, true)
  assert.equal(state.safety.canModifyAssetsSafely, true)
  assert.equal(state.safety.recommendedAction, 'proceed')
  assert.equal(state.transient, false)
  assert.ok(state.checkedAtMs > 0)
})

test('a compiling payload composes as reloading/compiling and refuses Unity API calls', async () => {
  const state = await compose({
    health: healthState({ heartbeatAgeMs: 2_000 }),
    reloadState: reloadState({ is_compiling: true }),
    status: null,
  })

  assert.equal(state.phase, 'reloading')
  assert.equal(state.reloadPhase, 'compiling')
  assert.equal(state.domain.phase, 'compiling')
  assert.equal(state.domain.source, 'payload')
  assert.equal(state.domain.generation, 'gen-a')
  assert.equal(state.domain.convergedSerial, 3)
  assert.equal(state.safety.canCallUnityApi, false)
  assert.equal(state.safety.canModifyAssetsSafely, false)
  assert.equal(state.safety.recommendedAction, 'wait_reload')
  assert.equal(state.transient, true)
})

test('an importing payload composes as reloading/importing', async () => {
  const state = await compose({
    health: healthState(),
    reloadState: reloadState({ is_updating: true }),
    status: 'editing',
  })

  assert.equal(state.phase, 'reloading')
  assert.equal(state.reloadPhase, 'importing')
  assert.equal(state.domain.phase, 'importing')
  assert.equal(state.safety.recommendedAction, 'wait_reload')
})

test('a managed domain reload composes as reloading without inventing a sub-phase', async () => {
  const state = await compose({
    health: healthState({ responsive: null, heartbeatAgeMs: null, cpuPercent: null, managedState: 'reloading' }),
    reloadState: null,
    status: null,
  })

  assert.equal(state.phase, 'reloading')
  assert.equal(state.reloadPhase, 'reloading')
  assert.equal(state.domain.phase, 'reloading')
  assert.equal(state.domain.source, 'native_broker')
  assert.equal(state.domain.convergedSerial, null, 'only the payload knows the serial')
  assert.equal(state.mainThread.state, 'unknown')
  assert.equal(state.safety.canCallUnityApi, false)
  assert.equal(state.safety.recommendedAction, 'wait_reload')
})

test('a wedged main thread composes as unresponsive and asks for a hang diagnosis', async () => {
  const state = await compose({
    health: healthState({ responsive: false, heartbeatAgeMs: 45_000, cpuPercent: 97 }),
    reloadState: reloadState(),
    status: { connected: false, error: 'native_request_timed_out' },
    stack: stackDiagnosis(),
  })

  assert.equal(state.phase, 'unresponsive')
  assert.equal(state.mainThread.state, 'unresponsive_busy')
  assert.equal(state.mainThread.cpuActive, true)
  assert.equal(state.mainThread.stackClass, 'busy')
  assert.equal(state.safety.canCallUnityApi, false)
  assert.equal(state.safety.canModifyAssetsSafely, false)
  assert.equal(state.safety.recommendedAction, 'diagnose_hang')
  assert.equal(state.channel.controlPipe, 'timeout')
  assert.match(state.detail, /45s/)
  assert.match(state.detail, /Game\.Player\.Tick/)
  assert.equal(state.transient, false)
})

test('an unresponsive editor without a stack says the stack class is unknown', async () => {
  const state = await compose({
    health: healthState({ responsive: false, heartbeatAgeMs: 45_000, cpuPercent: null }),
    reloadState: reloadState(),
    status: { connected: false, error: 'locus_connect_timeout' },
    stack: { status: 'unavailable', summary: 'the stack could not be captured (ptrace is not permitted)' },
  })

  assert.equal(state.phase, 'unresponsive')
  assert.equal(state.mainThread.state, 'unresponsive')
  assert.equal(state.mainThread.stackClass, 'unknown')
  assert.equal(state.mainThread.cpuActive, false)
  assert.equal(state.safety.recommendedAction, 'diagnose_hang')
})

test('a reloading domain outranks a stopped heartbeat: a reload is not a hang', async () => {
  const state = await compose({
    health: healthState({ responsive: false, heartbeatAgeMs: 45_000, managedState: 'reloading' }),
    reloadState: null,
    status: null,
  })

  assert.equal(state.phase, 'reloading')
  assert.equal(state.reloadPhase, 'reloading')
  assert.equal(state.domain.phase, 'reloading')
  assert.equal(state.safety.recommendedAction, 'wait_reload')
  assert.doesNotMatch(state.detail, /stopped heart-beating/)
})

// ─────────────────────────── process lifecycle ───────────────────────────

test('a cleanly closed editor composes as quit', async () => {
  const state = await compose({
    health: healthState({
      responsive: false,
      heartbeatAgeMs: 120_000,
      cpuPercent: null,
      liveness: { supported: true, state: 'gone', zombie: false },
    }),
    reloadState: null,
    status: null,
  })

  assert.equal(state.phase, 'quit')
  assert.equal(state.editorMode.value, 'unknown')
  assert.equal(state.domain.phase, 'none')
  assert.equal(state.domain.source, 'process')
  assert.equal(state.domain.generation, null)
  assert.equal(state.mainThread.state, 'unknown')
  assert.equal(state.safety.canCallUnityApi, false)
  assert.equal(state.safety.canModifyAssetsSafely, false)
  assert.match(state.detail, /shut down cleanly/)
})

test('a vanished editor that left EditorInstance.json behind composes as crashed', async () => {
  const crashRoot = mkdtempSync(join(tmpdir(), 'locus-editor-state-crash-'))
  mkdirSync(join(crashRoot, 'Library'), { recursive: true })
  writeFileSync(join(crashRoot, 'Library', 'EditorInstance.json'), '{"process_id": 4242}')
  try {
    const state = await compose(
      {
        health: healthState({
          responsive: false,
          heartbeatAgeMs: 120_000,
          cpuPercent: null,
          liveness: { supported: true, state: 'gone', zombie: false },
        }),
        reloadState: null,
        status: null,
      },
      { projectRoot: crashRoot, pipe: 'fake' },
    )

    assert.equal(state.phase, 'crashed')
    assert.match(state.detail, /did not shut down cleanly/)
  } finally {
    rmSync(crashRoot, { recursive: true, force: true })
  }
})

// ─────────────────────── honest degradation ───────────────────────

test('no evidence at all degrades to unknown instead of a fabricated phase', async () => {
  const state = await compose({ health: null, reloadState: null, status: null })

  assert.equal(state.phase, 'unknown')
  assert.equal(state.source, 'inference')
  assert.equal(state.confidence, 'low')
  assert.equal(state.reloadPhase, null)
  assert.equal(state.editorMode.value, 'unknown')
  assert.equal(state.domain.phase, 'unknown')
  assert.equal(state.domain.generation, null)
  assert.equal(state.domain.convergedSerial, null)
  assert.equal(state.mainThread.state, 'unknown')
  assert.equal(state.mainThread.cpuActive, false)
  assert.equal(state.mainThread.quiescentForMs, null)
  assert.equal(state.mainThread.stackClass, null)
  assert.equal(state.channel.controlPipe, 'not_checked')
  assert.equal(state.channel.latencyMs, null)
  assert.equal(state.safety.canCallUnityApi, false)
  assert.equal(state.safety.canModifyAssetsSafely, false)
  assert.equal(state.safety.recommendedAction, 'reconnect_control_pipe')
  assert.match(state.detail, /no editor evidence/)
})

test('a recent previous observation names the mode without claiming the pipe', async () => {
  const previous = {
    phase: 'playing',
    editorMode: { value: 'playing', source: 'pipe', confidence: 'high' },
    checkedAtMs: Date.now() - 30_000,
  }
  const state = await compose({
    health: null,
    reloadState: null,
    status: { connected: false, error: 'locus_not_connected' },
    previous,
  })

  assert.equal(state.phase, 'playing')
  assert.equal(state.editorMode.value, 'playing')
  assert.equal(state.editorMode.source, 'last_known')
  assert.equal(state.editorMode.confidence, 'medium')
  assert.ok(state.editorMode.staleMs >= 29_000)
  assert.equal(state.domain.phase, 'unknown')
  assert.equal(state.safety.canCallUnityApi, false, 'a last known mode cannot make the API callable')
  assert.equal(state.safety.canModifyAssetsSafely, false)
  assert.equal(state.safety.recommendedAction, 'reconnect_control_pipe')
})

test('a stale previous observation is not used', async () => {
  const previous = {
    editorMode: { value: 'editing', source: 'pipe', confidence: 'high' },
    checkedAtMs: Date.now() - 10 * 60_000,
  }
  const state = await compose({ health: null, reloadState: reloadState(), status: null, previous })

  assert.equal(state.phase, 'unknown')
  assert.equal(state.editorMode.source, 'unknown')
  assert.equal(state.editorMode.value, 'unknown')
})

// ─────────────────────────── status via the pool ───────────────────────────

test('the status message is read through the injected client', async () => {
  // Only the transport is exercised here; health and reload are injected so no
  // Unity editor is involved.
  const broker = await startFakeBroker()
  const client = new LocusClient({ pipe: 'fake', stream: broker.stream })
  await client.connect()
  try {
    const state = await composeEditorState(TARGET, {
      health: healthState({ managedState: 'unknown', editorStatus: '' }),
      reloadState: reloadState(),
      getClient: async () => client,
    })

    assert.equal(state.channel.controlPipe, 'connected')
    assert.equal(typeof state.channel.latencyMs, 'number')
    assert.equal(state.editorMode.source, 'pipe')
    assert.equal(state.editorMode.value, 'editing')
    assert.equal(state.phase, 'editing')
    assert.equal(state.safety.canCallUnityApi, true)
  } finally {
    await client.close('test done')
    await broker.close()
  }
})

// ─────────────────────────── output contract ───────────────────────────

test('the composed state keeps the documented field names', async () => {
  const state = await compose({ health: healthState(), reloadState: reloadState(), status: 'editing' })

  for (const key of ['phase', 'reloadPhase', 'editorMode', 'domain', 'mainThread', 'channel', 'safety', 'detail', 'source', 'confidence', 'transient', 'checkedAtMs']) {
    assert.ok(Object.hasOwn(state, key), `missing ${key}`)
  }
  for (const key of ['phase', 'generation', 'convergedSerial', 'source', 'confidence']) {
    assert.ok(Object.hasOwn(state.domain, key), `missing domain.${key}`)
  }
  for (const key of ['state', 'cpuActive', 'quiescentForMs', 'stackClass']) {
    assert.ok(Object.hasOwn(state.mainThread, key), `missing mainThread.${key}`)
  }
  for (const key of ['controlPipe', 'latencyMs', 'lastError']) {
    assert.ok(Object.hasOwn(state.channel, key), `missing channel.${key}`)
  }
  for (const key of ['canCallUnityApi', 'canModifyAssetsSafely', 'recommendedAction']) {
    assert.ok(Object.hasOwn(state.safety, key), `missing safety.${key}`)
  }
})

// ── out-of-process reload sub-phase (state probe T1) ───────────────────────

test('a reload probe fills the compiler sub-phase the payload cannot see', async () => {
  const state = await composeEditorState(TARGET, {
    health: healthState(),
    reloadState: reloadState({ is_compiling: true }),
    status: { connected: true, status: 'editing|Assets/Scenes/Main.unity', scenes: [], latencyMs: 1, error: null },
    reloadProbe: async () => ({
      supported: true,
      phase: 'loading_assemblies',
      symbol: 'MonoManager::LoadAssemblies',
    }),
  })

  assert.equal(state.phase, 'reloading')
  assert.equal(state.domain.phase, 'compiling')
  assert.equal(state.domain.reloadSubPhase, 'loading_assemblies')
  assert.equal(state.domain.confidence, 'high')
})

test('a probe without a symbol does not overwrite the payload phase', async () => {
  const state = await composeEditorState(TARGET, {
    health: healthState(),
    reloadState: reloadState({ is_compiling: true }),
    status: { connected: true, status: 'editing|Assets/Scenes/Main.unity', scenes: [], latencyMs: 1, error: null },
    reloadProbe: async () => ({ supported: true, phase: 'in_engine', symbol: null, note: 'the Unity PDB was not found' }),
  })

  assert.equal(state.domain.reloadSubPhase, 'compiling')
})

test('the reload probe is not asked when the editor is idle', async () => {
  let asked = 0
  const state = await composeEditorState(TARGET, {
    health: healthState(),
    reloadState: reloadState(),
    status: { connected: true, status: 'editing|Assets/Scenes/Main.unity', scenes: [], latencyMs: 1, error: null },
    reloadProbe: async () => {
      asked += 1
      return { phase: 'reloading' }
    },
  })

  assert.equal(asked, 0)
  assert.equal(state.domain.reloadSubPhase, null)
})
