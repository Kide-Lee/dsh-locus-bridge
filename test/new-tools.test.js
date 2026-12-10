import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocusClient } from '../src/locus-client.js'
import { __resetPoolForTest, __setClientForTest, shutdownPool } from '../src/client-pool.js'
import { resolvePipeName } from '../src/pipe-name.js'
import { toolDefinitions } from '../src/tools.js'
import {
  buildTestFilter,
  formatTestList,
  formatTestRun,
  isTerminalStatus,
  parseTestSnapshot,
} from '../src/test-runner.js'
import { buildCaptureRequest, parseCapture } from '../src/capture.js'
import { rewriteRunStatesOutput } from '../src/run-states.js'
import { readAssetGuid, projectRelative, assertSearchableAsset } from '../src/asset-graph.js'
import {
  batchBody,
  batchUndoToken,
  componentSearchBody,
  validateBatch,
  validateComponentSearch,
} from '../src/scene-batch.js'
import { startFakeBroker } from './fake-broker.js'

const tools = Object.fromEntries(toolDefinitions.map((definition) => [definition.name, definition]))

const PROJECT = mkdtempSync(join(tmpdir(), 'locus-new-tools-test-'))
mkdirSync(join(PROJECT, 'Assets', 'Prefabs'), { recursive: true })
mkdirSync(join(PROJECT, 'Assets', 'Scripts'), { recursive: true })
mkdirSync(join(PROJECT, 'ProjectSettings'), { recursive: true })
process.on('exit', () => rmSync(PROJECT, { recursive: true, force: true }))

writeFileSync(
  join(PROJECT, 'Assets', 'Prefabs', 'Player.prefab'),
  '%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Player\n',
)
writeFileSync(
  join(PROJECT, 'Assets', 'Prefabs', 'Player.prefab.meta'),
  'fileFormatVersion: 2\nguid: 0123456789abcdef0123456789abcdef\ntimeCreated: 1\n',
)
writeFileSync(join(PROJECT, 'Assets', 'Scripts', 'PlayerController.cs'), 'public class PlayerController {}\n')
writeFileSync(
  join(PROJECT, 'Assets', 'Scripts', 'PlayerController.cs.meta'),
  'fileFormatVersion: 2\nguid: fedcba9876543210fedcba9876543210\ntimeCreated: 2\n',
)

function ctx(overrides = {}) {
  return {
    agent: { session: { header: { cwd: PROJECT } } },
    signal: new AbortController().signal,
    publish: () => {},
    ...overrides,
  }
}

async function withEditor(fn, { onMessage } = {}) {
  const broker = await startFakeBroker({ onMessage })
  const client = new LocusClient({ pipe: 'fake', stream: broker.stream })
  await client.connect()
  __resetPoolForTest()
  __setClientForTest(resolvePipeName({ projectRoot: PROJECT }), client)
  try {
    return await fn({ broker, client })
  } finally {
    await shutdownPool()
    __resetPoolForTest()
    await broker.close()
  }
}

// ── unity_test ──────────────────────────────────────────────────────────────

test('unity_test runs to a terminal status and renders the counts', async () => {
  await withEditor(async ({ broker }) => {
    void broker
    const result = await tools.unity_test.execute({ action: 'run' }, ctx())
    assert.equal(result.status, 'passed')
    assert.equal(result.total, 2)
    assert.equal(result.passed, 2)
    assert.match(result.text, /Unity Test run passed/)
    assert.match(result.text, /2 total, 2 passed, 0 failed/)
  })
})

test('unity_test list reports discovery and the filter reaches the wire', async () => {
  const requests = []
  await withEditor(
    async () => {
      const result = await tools.unity_test.execute(
        { action: 'list', groups: ['^Game\\.'] , categories: ['Fast'] },
        ctx(),
      )
      assert.equal(result.total, 2)
      assert.match(result.text, /Game\.Tests\.CombatTests\.Damage/)
    },
    { onMessage: (request) => {
      if (request.type === 'unity_test_list') requests.push(JSON.parse(request.message))
      return undefined
    } },
  )
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].groups, ['^Game\\.'])
  assert.deepEqual(requests[0].categories, ['Fast'])
})

test('unity_test filter rejects an unknown mode before any call', () => {
  assert.throws(() => buildTestFilter({ mode: 'runtime' }), /mode must be one of/)
  assert.throws(() => buildTestFilter({ maxResults: 9000 }), /max_results must be an integer/)
  assert.deepEqual(buildTestFilter({ mode: 'edit', tests: ['A'], maxResults: 5 }), {
    mode: 'edit',
    tests: ['A'],
    max_results: 5,
  })
})

test('a terminal snapshot status is recognised, a running one is not', () => {
  for (const status of ['passed', 'failed', 'cancelled', 'error']) assert.equal(isTerminalStatus(status), true)
  for (const status of ['running', 'starting', '']) assert.equal(isTerminalStatus(status), false)
})

test('snapshot parsing normalises the Unity snake_case answer', () => {
  const snapshot = parseTestSnapshot(
    JSON.stringify({ run_id: 'r', status: 'passed', current_test: '', total: 1, passed: 1, duration_ms: 7 }),
  )
  assert.equal(snapshot.runId, 'r')
  assert.equal(snapshot.durationMs, 7)
  assert.deepEqual(snapshot.failures, [])
})

test('a failed run renders the failure message and stack', () => {
  const text = formatTestRun(
    {
      status: 'failed',
      mode: 'Edit',
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      inconclusive: 0,
      durationMs: 12,
      error: '',
      failures: [
        {
          full_name: 'Game.Tests.CombatTests.Damage',
          result_state: 'Failed',
          duration_ms: 3,
          message: 'Expected 9 but was 8',
          stack_trace: 'at Game.Tests.CombatTests.Damage ()',
        },
      ],
      results: [],
    },
    { resultDetail: 'failures' },
  )
  assert.match(text, /\[Failed\] Game\.Tests\.CombatTests\.Damage/)
  assert.match(text, /Expected 9 but was 8/)
  assert.match(text, /at Game\.Tests\.CombatTests\.Damage/)
})

test('list formatting reports truncation and the matched count', () => {
  const text = formatTestList({ mode: 'Edit', matched: 1, truncated: true, tests: [{ full_name: 'A.B', assembly: 'T' }] })
  assert.match(text, /1 test\(s\) matched in Edit \(truncated by max_results\)/)
  assert.match(text, /- A\.B \[T\]/)
})

// ── unity_capture_viewport ───────────────────────────────────────────────────────────

test('unity_capture_viewport returns the PNG path and the text summary', async () => {
  await withEditor(async () => {
    const result = await tools.unity_capture_viewport.execute(
      { request_editor_status: 'editing', target: 'game' },
      ctx(),
    )
    assert.match(result.path, /fake\.png$/)
    assert.match(result.text, /1280x720 px, image\/png/)
    assert.match(result.text, /downscaled from 2560x1440/)
  })
})

test('capture renders the image block itself, so no second read is needed', () => {
  const image = {
    attachmentId: 'att-1',
    mediaType: 'image/png',
    bytes: 100,
    width: 4,
    height: 2,
  }
  const definition = tools.unity_capture_viewport
  const withImage = definition.output.render({}, { text: 'summary', image })
  assert.equal(withImage.length, 2)
  assert.deepEqual(withImage[0], { type: 'text', text: 'summary' })
  assert.equal(withImage[1].type, 'image')
  assert.equal(withImage[1].attachment.attachmentId, 'att-1')

  // Without a committed image (no attachment store, text-only route) the
  // result stays text-only rather than claiming an attachment it lacks.
  const withoutImage = definition.output.render({}, { text: 'summary' })
  assert.equal(withoutImage.length, 1)
  assert.equal(withoutImage[0].type, 'text')
})

test('capture request uses the camelCase payload the broker parses', () => {
  const payload = JSON.parse(buildCaptureRequest({ target: 'GAME', max_long_edge: 2048 }))
  assert.deepEqual(payload, { target: 'game', maxLongEdge: 2048 })
  assert.equal(JSON.parse(buildCaptureRequest({ target: 'scene', window_title: ' Console ' })).windowTitle, 'Console')
  assert.throws(() => buildCaptureRequest({ target: 'screen' }), /target must be one of/)
  assert.throws(() => buildCaptureRequest({ target: 'game', max_long_edge: 9000 }), /max_long_edge must be an integer/)
})

test('capture parsing falls back to the original dimensions', () => {
  const captured = parseCapture(
    JSON.stringify({ target: 'scene', title: 'S', path: 'a.png', width: 10, height: 20, originalWidth: 40, originalHeight: 80 }),
  )
  assert.equal(captured.sourceWidth, 40)
  assert.equal(captured.sourceHeight, 80)
  assert.throws(() => parseCapture('{}'), /did not report a file path/)
})

// ── unity_asset_graph ───────────────────────────────────────────────────────

test('the GUID is read from the asset .meta file', () => {
  assert.equal(readAssetGuid(PROJECT, 'Assets/Prefabs/Player.prefab'), '0123456789abcdef0123456789abcdef')
  assert.equal(projectRelative(PROJECT, 'Assets/Prefabs/Player.prefab'), 'Assets/Prefabs/Player.prefab')
})

test('an asset without a .meta explains why it has no references', () => {
  assert.throws(
    () => readAssetGuid(PROJECT, 'Assets/Scripts/Missing.cs'),
    /has no \.meta file/,
  )
})

test('only scenes and prefabs are searchable through the bridge', () => {
  assert.equal(assertSearchableAsset(PROJECT, 'Assets/Prefabs/Player.prefab'), 'Assets/Prefabs/Player.prefab')
  assert.throws(() => assertSearchableAsset(PROJECT, 'Assets/Prefabs/Player.mat'), /is not a scene or prefab/)
})

test('references compile the guid into a scene scan and report the attach points', async () => {
  const requests = []
  await withEditor(
    async () => {
      const result = await tools.unity_asset_graph.execute(
        {
          action: 'references',
          path: 'Assets/Prefabs/Player.prefab',
          file_path: 'Assets/Scenes/Main.unity',
        },
        ctx(),
      )
      assert.equal(result.guid, '0123456789abcdef0123456789abcdef')
      assert.match(result.text, /Attach points of Assets\/Prefabs\/Player\.prefab/)
      assert.match(result.text, /inside Assets\/Scenes\/Main\.unity/)
      assert.match(result.text, /Root\/Player/)
    },
    { onMessage: (request) => {
      if (request.type === 'execute_code') requests.push(request.message)
      return undefined
    } },
  )
  assert.equal(requests.length, 1)
  // The GUID and the scene scope both travel as C# string literals, because
  // `search_yaml` matches names only and never a GUID.
  assert.match(requests[0], /var targetGuid = "0123456789abcdef0123456789abcdef"/)
  assert.match(requests[0], /string sceneFilter = "Assets\/Scenes\/Main\.unity"/)
  assert.match(requests[0], /MonoScript\.FromMonoBehaviour/)
})

test('references without a file to search inside answers from the project index', async () => {
  // No broker, no file_path: the on-disk index answers instead of refusing, and
  // says so, because "no references among the open scenes" and "no references in
  // the project" are different answers.
  const result = await tools.unity_asset_graph.execute({ action: 'references', path: 'Assets/Prefabs/Player.prefab' }, ctx())
  assert.equal(result.guid, '0123456789abcdef0123456789abcdef')
  assert.match(result.text, /read from the project YAML on disk/)
  assert.match(result.text, /source: project index/)
})

test('usages list attach points for the script guid', async () => {
  const requests = []
  await withEditor(
    async () => {
      const result = await tools.unity_asset_graph.execute(
        {
          action: 'usages',
          path: 'Assets/Scripts/PlayerController.cs',
          file_path: 'Assets/Scenes/Main.unity',
        },
        ctx(),
      )
      assert.equal(result.guid, 'fedcba9876543210fedcba9876543210')
      assert.match(result.text, /Attach points of Assets\/Scripts\/PlayerController\.cs/)
      assert.match(result.text, /inside Assets\/Scenes\/Main\.unity/)
    },
    { onMessage: (request) => {
      if (request.type === 'execute_code') requests.push(request.message)
      return undefined
    } },
  )
  assert.equal(requests.length, 1)
  assert.match(requests[0], /var targetGuid = "fedcba9876543210fedcba9876543210"/)
  // Regression: a `var wantedMember = null` binding was CS0815 whenever no
  // member was asked for, so the whole snippet failed to compile. The member
  // name only ever entered through the inline check, so no such binding exists.
  assert.doesNotMatch(requests[0], /var wantedMember/)
  assert.doesNotMatch(requests[0], /=\s*null;\s*$/m)
})

test('usages with a member name that field in the scan', async () => {
  const requests = []
  await withEditor(
    async () => {
      await tools.unity_asset_graph.execute(
        {
          action: 'usages',
          path: 'Assets/Scripts/PlayerController.cs',
          file_path: 'Assets/Scenes/Main.unity',
          member: 'maxHealth',
        },
        ctx(),
      )
    },
    { onMessage: (request) => {
      if (request.type === 'execute_code') requests.push(request.message)
      return undefined
    } },
  )
  assert.match(requests[0], /FindProperty\("maxHealth"\)/)
})

// ── generated C# must compile ───────────────────────────────────────────────

/**
 * Every generated snippet is compiled by Unity, so a text-only assertion can
 * bless source that no C# compiler accepts (`var x = null` → CS0815). These
 * checks catch the two shapes that actually shipped broken.
 */
test('generated snippets never assign null to an implicitly typed variable', async () => {
  // `usages` without a member is the shape that shipped broken: the snippet
  // carried `var wantedMember = null` and Unity answered CS0815, so the whole
  // call failed before doing any work. Capture the snippet the tool really
  // sends rather than re-deriving it.
  const requests = []
  await withEditor(
    async () => {
      await tools.unity_asset_graph.execute(
        { action: 'usages', path: 'Assets/Scripts/PlayerController.cs', file_path: 'Assets/Scenes/Main.unity' },
        ctx(),
      )
    },
    { onMessage: (request) => {
      if (request.type === 'execute_code') requests.push(request.message)
      return undefined
    } },
  )
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requests[0], /\bvar\s+\w+\s*=\s*null\b/, 'usages must not emit "var x = null" (CS0815)')

  const local = {
    'find(component)': componentSearchBody(validateComponentSearch({ component_type: 'Transform' })),
    'batch': batchBody(
      validateBatch({
        edits: [
          {
            scene_path: 'Assets/Scenes/Main.unity',
            object_path: 'Root/Player',
            component_type: 'Transform',
            property_path: 'm_LocalPosition.x',
            value: 1,
          },
        ],
      }),
    ),
  }
  for (const [label, body] of Object.entries(local)) {
    assert.doesNotMatch(body, /\bvar\s+\w+\s*=\s*null\b/, `${label} must not emit "var x = null" (CS0815)`)
  }
})

// ── unity_scene find / batch / undo ─────────────────────────────────────────

test('find validates its component type and limit', () => {
  assert.throws(() => validateComponentSearch({}), /component_type is required/)
  assert.throws(() => validateComponentSearch({ component_type: 'Rigidbody', limit: 5000 }), /limit must be an integer/)
  assert.deepEqual(validateComponentSearch({ component_type: 'Rigidbody' }), {
    componentType: 'Rigidbody',
    includeInactive: false,
    limit: 200,
    scenePath: null,
  })
})

test('the find snippet embeds the type as a C# string literal, not source', () => {
  const body = componentSearchBody(validateComponentSearch({ component_type: 'Rigidbody" + Evil() + "' }))
  assert.match(body, /var wanted = "Rigidbody\\" \+ Evil\(\) \+ \\"/)
})

test('batch validates every write and reports the offending index', () => {
  assert.throws(() => validateBatch({ edits: [] }), /edits must be a non-empty array/)
  assert.throws(
    () => validateBatch({ edits: [{ scene_path: 'S', object_path: 'P', component_type: 'Transform', property_path: 'x' }] }),
    /edits\[0\]\.value is required/,
  )
  const request = validateBatch({
    edits: [
      {
        scene_path: 'Assets/Scenes/Main.unity',
        object_path: 'Root/Player',
        component_type: 'Transform',
        property_path: 'm_LocalPosition',
        value: '1,2,3',
      },
    ],
  })
  assert.equal(request.writes.length, 1)
  // Plain text, not JSON: the snippet's WriteValue reads the bare value. A JSON
  // encoding stored the quotes as part of a string (`"1,2,3"` in the scene).
  assert.equal(request.writes[0].value, '1,2,3')
  assert.equal(request.save, true)
})

test('batch encodes scalar values as the plain text WriteValue parses', () => {
  const write = (value) =>
    validateBatch({
      edits: [
        {
          scene_path: 'S',
          object_path: 'P',
          component_type: 'T',
          property_path: 'x',
          value,
        },
      ],
    }).writes[0].value
  // Strings keep no JSON quotes; numbers/bools keep their C#-parseable form.
  assert.equal(write('Hello World'), 'Hello World')
  assert.equal(write('say "hi"'), 'say "hi"')
  assert.equal(write(1.5), '1.5')
  assert.equal(write(true), 'true')
  // A vector stays the comma text the snippet splits on.
  assert.equal(write('0,1,0'), '0,1,0')
  // Compound values have no plain-text form the snippet can apply.
  assert.throws(() => write({ x: 1 }), /value must be a scalar/)
  assert.throws(() => write([1, 2]), /value must be a scalar/)
  assert.throws(() => write(Number.NaN), /finite number/)
})

test('an undo token carries the value each batch write replaced', () => {
  const token = batchUndoToken({
    undoGroup: 12,
    results: [
      {
        scenePath: 'Assets/Scenes/Main.unity',
        objectPath: 'Root/Player',
        component: 'Transform',
        componentIndex: 0,
        propertyPath: 'm_LocalPosition',
        before: '0,1,0',
        after: '1,2,3',
      },
    ],
  })
  assert.equal(token.kind, 'scene-batch')
  assert.equal(token.undoGroup, 12)
  assert.equal(token.writes[0].before, '0,1,0')
  assert.equal(token.writes[0].componentType, 'Transform')
})

test('unity_scene batch applies writes and returns an undo token', async () => {
  await withEditor(
    async () => {
      const result = await tools.unity_scene.execute(
        {
          action: 'batch',
          edits: [
            {
              scene_path: 'Assets/Scenes/Main.unity',
              object_path: 'Root/Player',
              component_type: 'Transform',
              property_path: 'm_LocalPosition',
              value: '1,2,3',
            },
          ],
        },
        ctx(),
      )
      assert.match(result.text, /Applied 1 field write\(s\) as one transaction/)
      assert.equal(result.undo.kind, 'scene-batch')
    },
    {
      // The batch snippet prints the transaction summary itself.
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'execute_code') return undefined
        if (!request.message.includes('Locus batch edit')) return undefined
        socket.write(
          JSON.stringify({
            type: 'response',
            reply_to: request.id,
            ok: true,
            message: JSON.stringify({
              applied: 1,
              failed: 0,
              undoGroup: 7,
              savedScenes: ['Assets/Scenes/Main.unity'],
              results: [
                {
                  scenePath: 'Assets/Scenes/Main.unity',
                  objectPath: 'Root/Player',
                  component: 'Transform',
                  componentIndex: 0,
                  propertyPath: 'm_LocalPosition',
                  before: '0,1,0',
                  after: '1,2,3',
                },
              ],
              errors: [],
            }),
          }) + '\n',
        )
        return true
      },
    },
  )
})

test('unity_scene find lists the objects carrying a component', async () => {
  await withEditor(
    async () => {
      const result = await tools.unity_scene.execute(
        { action: 'find', component_type: 'Rigidbody' },
        ctx(),
      )
      assert.match(result.text, /1 object\(s\) carry Rigidbody/)
      assert.match(result.text, /Root\/Player/)
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'execute_code') return undefined
        if (!request.message.includes('"component", wanted')) return undefined
        socket.write(
          JSON.stringify({
            type: 'response',
            reply_to: request.id,
            ok: true,
            message: JSON.stringify({
              component: 'Rigidbody',
              count: 1,
              truncated: false,
              objects: [
                {
                  scenePath: 'Assets/Scenes/Main.unity',
                  objectPath: 'Root/Player',
                  name: 'Player',
                  component: 'Rigidbody',
                  componentType: 'UnityEngine.Rigidbody',
                  componentIndex: 2,
                  active: true,
                },
              ],
            }),
          }) + '\n',
        )
        return true
      },
    },
  )
})

test('unity_scene undo without a token is refused', async () => {
  await assert.rejects(
    () => tools.unity_scene.execute({ action: 'undo' }, ctx()),
    /requires the `undo` token a `batch` returned/,
  )
})

test('every declared output property is allowed by its own schema', () => {
  // DSH throws ToolOutputError when a returned key is not in `output.schema`,
  // and `additionalProperties: false` turns that into a hard failure. The keys
  // below are the union over every action each tool can take, so a newly added
  // action has to declare what it returns here.
  const returns = {
    // flavor/version come from ProjectVersion.txt; responsive and diagnosis only
    // when the broker has the state probe.
    unity_status: {
      text: '',
      connected: false,
      status: '',
      scenes: [],
      pipe: '',
      flavor: '',
      version: '',
      responsive: false,
      diagnosis: '',
    },
    unity_execute: { output: '', cancelled: false, maxMainThreadBlockedMs: 0 },
    unity_run_states: { text: '' },
    unity_set_play_mode: { text: '', status: '' },
    unity_get_console_log: { text: '' },
    unity_recompile: { text: '', status: '', operationId: '', elapsedMs: 0 },
    unity_test: { text: '', status: '', total: 0, passed: 0, failed: 0, skipped: 0 },
    unity_test_list: { text: '', status: '', total: 0, passed: 0, failed: 0, skipped: 0 },
    unity_test_run: { text: '', status: '', total: 0, passed: 0, failed: 0, skipped: 0 },
    // read → snapshot, apply → undo
    unity_asset: { text: '', revision: '', snapshot: {}, undo: {} },
    // `source` says whether the answer came from the open scene or the on-disk index
    unity_asset_graph: { text: '', guid: '', source: '' },
    // image is present only when the attachment store accepted the capture
    unity_capture_viewport: { text: '', path: '', image: {} },
    // batch → undo
    unity_scene: { text: '', undo: { kind: 'scene-batch', writes: [] } },
    unity_hot_reload: { text: '', hot: [], needCompile: [], failed: [], supported: true, patches: [] },
    unity_asset_search: { text: '', total: 0, partial: false, assets: [] },
    unity_yaml_read: { text: '', path: '', source: '', total: 0 },
    unity_yaml_search: { text: '', matches: [], scanned: 0 },
    unity_lock: { text: '', action: '', held: false, acquired: false, holder: '', path: '' },
    unity_release: { text: '', released: true, holder: '' },
    unity_ref_search: { text: '' },
    unity_code_usages: { text: '' },
    unity_dialog: {
      text: '',
      available: true,
      reason: '',
      pid: 0,
      dialogs: [],
      clicked: false,
      status: '',
      message: '',
    },
    unity_offline_docs: { text: '', action: '', imported: false, state: '', version: '', results: [] },
  }
  for (const definition of toolDefinitions) {
    const schema = definition.output?.schema
    assert.ok(schema, `${definition.name} declares no output schema`)
    assert.equal(schema.additionalProperties, false, `${definition.name} must close its output schema`)
    const declared = Object.keys(schema.properties ?? {})
    const produced = Object.keys(returns[definition.name] ?? {})
    assert.ok(produced.length > 0, `${definition.name} is missing from this audit`)
    for (const key of produced) {
      assert.ok(declared.includes(key), `${definition.name} returns "${key}" but its schema does not declare it`)
    }
  }
})


// ── unity_run_states ────────────────────────────────────────────────────────

const RUN_STATES_BODY = [
  'status: ok',
  'final_state: watch',
  'frames: 12',
  'duration_ms: 250',
  'print_lines: 2',
  'print_tokens_estimate: 4',
  'prints:',
  'hello',
  'world',
  '',
].join('\n')

function runStatesReply(socket, request, body, ok = true) {
  socket.write(
    JSON.stringify({ type: 'response', reply_to: request.id, ok, ...(ok ? { message: body } : { error: body }) }) +
      '\n',
  )
  return true
}

test('unity_run_states sends the state machine and renders its result', async () => {
  const seen = []
  await withEditor(
    async () => {
      const result = await tools.unity_run_states.execute(
        {
          request_editor_status: 'editing',
          initial_state: 'start',
          states: [
            {
              name: 'start',
              variables: 'int frames = 0;',
              start: 'ctx.Print("entered");',
              update: 'frames++; if (frames > 2) ctx.Done("done");',
            },
          ],
        },
        ctx(),
      )
      assert.equal(result.text, RUN_STATES_BODY)
      const request = seen.find((entry) => entry.type === 'run_states')
      assert.deepEqual(request.message, {
        request_editor_status: 'editing',
        initial_state: 'start',
        states: [
          {
            name: 'start',
            variables: 'int frames = 0;',
            start: 'ctx.Print("entered");',
            update: 'frames++; if (frames > 2) ctx.Done("done");',
          },
        ],
      })
      // run_states is an observation harness; upstream does not open an edit
      // session for it, so neither do we.
      assert.equal(seen.some((entry) => entry.type === 'begin_edit_session'), false)
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type === 'run_states') {
          seen.push({ type: request.type, message: request.type === 'run_states' ? JSON.parse(request.message) : null })
        }
        if (request.type === 'run_states') return runStatesReply(socket, request, RUN_STATES_BODY)
        return undefined
      },
    },
  )
})

test('unity_run_states validates the state machine before connecting', async () => {
  const cases = [
    [{ request_editor_status: 'editing', initial_state: 'a', states: [] }, /at least one state/],
    [{ request_editor_status: 'editing', initial_state: 'a', states: [{ name: 'b', update: 'x' }] }, /not one of the declared states/],
    [{ request_editor_status: 'editing', initial_state: 'a', states: [{ name: 'a', update: '' }] }, /states\[0\]\.update/],
    [
      {
        request_editor_status: 'editing',
        initial_state: 'a',
        states: [
          { name: 'a', update: 'x' },
          { name: 'a', update: 'y' },
        ],
      },
      /Duplicate state name/,
    ],
  ]
  for (const [args, pattern] of cases) {
    const result = await tools.unity_run_states.execute(args, ctx())
    assert.match(result.text, pattern)
  }
})

test('unity_run_states refuses enable_non_public_access instead of silently ignoring it', async () => {
  // Upstream's schema gives run_states the same default-true switch as
  // unity_execute, because its compile server can relax internal access. This
  // bridge compiles state bodies inside the editor, where that is impossible, so
  // a `true` has to be an error — accepting it would promise access that cannot
  // be granted.
  const seen = []
  await withEditor(
    async () => {
      const rejected = await tools.unity_run_states.execute(
        {
          request_editor_status: 'editing',
          initial_state: 'a',
          states: [{ name: 'a', update: 'ctx.Done();' }],
          enable_non_public_access: true,
        },
        ctx(),
      )
      assert.match(rejected.text, /^Error: enable_non_public_access cannot be enabled for unity_run_states/)
      assert.match(rejected.text, /IgnoresAccessChecksTo/)
      assert.equal(seen.some((entry) => entry.type === 'run_states'), false)

      const accepted = await tools.unity_run_states.execute(
        {
          request_editor_status: 'editing',
          initial_state: 'a',
          states: [{ name: 'a', update: 'ctx.Done();' }],
          enable_non_public_access: false,
        },
        ctx(),
      )
      assert.equal(accepted.text, RUN_STATES_BODY)
    },
    {
      onMessage: (request, _helpers, socket) => {
        seen.push(request)
        if (request.type === 'run_states') return runStatesReply(socket, request, RUN_STATES_BODY)
        return undefined
      },
    },
  )
})

test('unity_run_states advertises enable_non_public_access as false-only', () => {
  const spec = tools.unity_run_states.parameters.enable_non_public_access
  const branches = spec.oneOf ?? []
  assert.equal(branches.length, 2)
  assert.deepEqual(
    branches.map((branch) => branch.const).sort(),
    [false, true],
  )
  // Neither branch may be required, and there is no default: the switch stays
  // optional exactly as upstream leaves it, only narrowed to what is supported.
  assert.equal(Object.hasOwn(spec, 'default'), false)
  assert.equal(spec.required, undefined)
})

test('unity_run_states refuses a mismatched editor state before sending', async () => {
  const seen = []
  await withEditor(
    async () => {
      const result = await tools.unity_run_states.execute(
        { request_editor_status: 'playing', initial_state: 'a', states: [{ name: 'a', update: 'ctx.Done();' }] },
        ctx(),
      )
      assert.match(result.text, /^Error: Unity Editor status is "editing"/)
      assert.equal(seen.some((entry) => entry.type === 'run_states'), false)
    },
    {
      onMessage: (request) => {
        seen.push(request)
        return undefined
      },
    },
  )
})

test('unity_run_states surfaces an error result as tool text', async () => {
  const body = 'status: error\nfinal_state: a\nframes: 1\nduration_ms: 2\nmessage: boom\n'
  await withEditor(
    async () => {
      const result = await tools.unity_run_states.execute(
        { request_editor_status: 'editing', initial_state: 'a', states: [{ name: 'a', update: 'ctx.Fail("boom");' }] },
        ctx(),
      )
      assert.match(result.text, /^Error: status: error/)
      assert.match(result.text, /message: boom/)
    },
    {
      onMessage: (request, _helpers, socket) =>
        request.type === 'run_states' ? runStatesReply(socket, request, body, false) : undefined,
    },
  )
})

test('run_states large output is saved and summarized', async () => {
  const body = [
    'status: ok',
    'final_state: a',
    'frames: 1',
    'duration_ms: 2',
    'print_lines: 1',
    'print_tokens_estimate: 100001',
    'prints:',
    'x',
    '',
  ].join('\n')
  const summary = await rewriteRunStatesOutput(PROJECT, body)
  assert.match(summary, /result_file: /)
  assert.match(summary, /print_output: too large/)
  assert.doesNotMatch(summary, /^x$/m)
  const file = summary.match(/^result_file: (.*)$/m)[1]
  assert.equal(readFileSync(file, 'utf8'), body)
})

test('run_states reads size fields only from the header', async () => {
  const body = [
    'status: ok',
    'print_tokens_estimate: 4',
    'prints:',
    'print_tokens_estimate: 100001',
    '',
  ].join('\n')
  assert.equal(await rewriteRunStatesOutput(PROJECT, body), body)
})

test('run_states past the hard limit is refused, not silently truncated', async () => {
  const body = 'status: ok\nprint_lines: 400000\nprint_tokens_estimate: 1000001\nprint_output: too large\n'
  await assert.rejects(() => rewriteRunStatesOutput(PROJECT, body), /hard limit of 1000000/)
})
