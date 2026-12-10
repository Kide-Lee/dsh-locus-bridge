import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocusClient } from '../src/locus-client.js'
import { __resetPoolForTest, __setClientForTest, shutdownPool } from '../src/client-pool.js'
import { resolvePipeName } from '../src/pipe-name.js'
import { toolDefinitions } from '../src/tools.js'
import { sceneSetCode } from '../src/scene-set.js'
import { HOME_ENV } from '../src/settings.js'
import { startFakeBroker } from './fake-broker.js'

const tools = Object.fromEntries(toolDefinitions.map((definition) => [definition.name, definition]))

// `unity_execute` now checks the skill activation generation before running a
// snippet. Point that store at a throwaway home so a developer machine that has
// activated skills never influences these fixtures (or gets written to).
const BRIDGE_HOME = mkdtempSync(join(tmpdir(), 'locus-workflow-home-'))
const PREVIOUS_BRIDGE_HOME = process.env[HOME_ENV]
process.env[HOME_ENV] = BRIDGE_HOME
process.on('exit', () => {
  rmSync(BRIDGE_HOME, { recursive: true, force: true })
  if (PREVIOUS_BRIDGE_HOME === undefined) delete process.env[HOME_ENV]
  else process.env[HOME_ENV] = PREVIOUS_BRIDGE_HOME
})

// Project resolution validates `Assets/` + `ProjectSettings/`, so the fixture is
// a real tree rather than a string that happens to look like a path.
const PROJECT = mkdtempSync(join(tmpdir(), 'locus-workflow-test-'))
mkdirSync(join(PROJECT, 'Assets'), { recursive: true })
mkdirSync(join(PROJECT, 'ProjectSettings'), { recursive: true })
process.on('exit', () => rmSync(PROJECT, { recursive: true, force: true }))

function ctx(overrides = {}) {
  return {
    agent: { session: { header: { cwd: PROJECT } } },
    signal: new AbortController().signal,
    publish: () => {},
    ...overrides,
  }
}

async function withEditor(fn, options = {}) {
  const reconnect = { dropped: false }
  let broker
  // Fallback editor behaviour for the default tests: acknowledge a recompile and
  // simulate exactly one domain reload (the fake broker answers the rest).
  const defaultOnMessage = (request, _helpers, socket) => {
    if (request.type !== 'request_recompile') return undefined
    socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'recompile_started' }) + '\n')
    if (!reconnect.dropped) {
      reconnect.dropped = true
      setTimeout(() => {
        socket.destroy()
        broker.acceptAfterDrop()
      }, 5)
    }
    return true
  }
  const onMessage = options.onMessage || defaultOnMessage
  broker = await startFakeBroker({ onMessage })
  const client = new LocusClient({ pipe: 'fake', stream: broker.stream })
  await client.connect()
  __resetPoolForTest()
  __setClientForTest(resolvePipeName({ projectRoot: PROJECT }), client)
  try {
    return await fn({ broker, client, reconnect })
  } finally {
    await shutdownPool()
    __resetPoolForTest()
    await broker.close()
  }
}

/** Message log of everything the fake broker received. */
function recorder(requests) {
  // Record the request and let the fake broker answer it (its built-ins cover
  // status, capabilities, assets, scenes and the recompile register).
  return (request) => {
    requests.push(request)
    return undefined
  }
}

test('unity_recompile waits across a dropped connection and converges', async () => {
  const requests = []
  await withEditor(
    async ({ broker }) => {
      const result = await tools.unity_recompile.execute(
        {
          editor_status: 'editing',
          reason: 'test',
          sync: { mode: 'targeted', paths: ['Assets/Scripts/Player.cs'] },
        },
        ctx(),
      )
      assert.equal(result.status, 'ok')
      assert.match(result.text, /compiled and the domain reloaded/)
      const request = requests.find((item) => item.type === 'request_recompile')
      const body = JSON.parse(request.message)
      assert.equal(body.schema, 1)
      assert.equal(body.syncMode, 'targeted')
      assert.deepEqual(body.paths, ['Assets/Scripts/Player.cs'])
      const polls = requests.filter((item) => item.type === 'get_compile_result')
      assert.ok(polls.length >= 1, 'polled the compile result on a fresh connection')
      assert.equal(polls[polls.length - 1].message, body.operationId)
      assert.equal(broker.clientCount, 1, 'the client reconnected exactly once')
    },
    { onMessage: recorder(requests) },
  )
})

function adoptingBroker(requests) {
  // Another client's compile owns the register on the first request. Once it
  // finishes, our own re-request is accepted — upstream 0.9.2 then compiles
  // again so the loaded assemblies reflect the CURRENT sources.
  let compileRequests = 0
  return (request, _helpers, socket) => {
    requests.push(request)
    if (request.type === 'request_recompile') {
      compileRequests += 1
      if (compileRequests === 1) {
        socket.write(
          JSON.stringify({
            type: 'response',
            reply_to: request.id,
            ok: false,
            error: 'recompile_in_progress; operation_id=op-existing; Unity 重编译请求正在进行中。',
          }) + '\n',
        )
      } else {
        socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'recompile_started' }) + '\n')
      }
      return true
    }
    if (request.type === 'get_compile_result') {
      socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'ok' }) + '\n')
      return true
    }
    return undefined
  }
}

test('unity_recompile adopts an in-flight compile and then compiles its own sources', async () => {
  const requests = []
  await withEditor(
    async () => {
      const result = await tools.unity_recompile.execute({ editor_status: 'editing' }, ctx())
      assert.equal(result.status, 'ok')
      assert.match(
        result.text,
        /Adopted an in-flight compile \(operation op-existing\) and requested this compile afterwards\./,
      )
      const compileRequests = requests.filter((item) => item.type === 'request_recompile')
      assert.equal(compileRequests.length, 2, 'adopting is followed by a re-request')
      const ours = JSON.parse(compileRequests[1].message).operationId
      assert.notEqual(ours, 'op-existing')
      const polls = requests.filter((item) => item.type === 'get_compile_result')
      assert.equal(polls.at(-1).message, ours, 'the final result belongs to our own compile')
    },
    { onMessage: adoptingBroker(requests) },
  )
})

test('unity_recompile waits out the compile Unity starts right after a not_needed verdict', async () => {
  const requests = []
  let reloadReads = 0
  await withEditor(
    async () => {
      const result = await tools.unity_recompile.execute({ editor_status: 'editing' }, ctx())
      assert.equal(result.status, 'not_needed')
      assert.match(result.text, /no assemblies needed rebuilding/)
    },
    {
      onMessage: (request, _helpers, socket) => {
        requests.push(request)
        const respond = (body) =>
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ...body }) + '\n')
        if (request.type === 'request_recompile') {
          respond({ ok: true, message: 'recompile_started' })
          return true
        }
        if (request.type === 'get_compile_result') {
          respond({ ok: true, message: 'not_needed' })
          return true
        }
        if (request.type === 'get_reload_state') {
          reloadReads += 1
          // Reads 1-2 are the pre-request probes; 3-4 are the trailing compile
          // Unity queued behind the no-op verdict; from 5 on it is idle again.
          const busy = reloadReads === 3 || reloadReads === 4
          respond({
            ok: true,
            message: JSON.stringify({
              session_id: 'session',
              domain_generation: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              converged_serial: 1,
              is_compiling: busy,
              is_updating: false,
            }),
          })
          return true
        }
        return undefined
      },
    },
  )
  assert.ok(reloadReads >= 5, 'settled only after two consecutive idle reads')
})

test('a follow-up compile after not_needed is reported as compiled', async () => {
  const requests = []
  let reloadReads = 0
  await withEditor(
    async () => {
      const result = await tools.unity_recompile.execute({ editor_status: 'editing' }, ctx())
      // Upstream `follow_up_compile_converged`: the no-op verdict is upgraded
      // when the convergence serial advanced, because assemblies were rebuilt.
      assert.equal(result.status, 'ok')
      assert.match(result.text, /follow-up compile rebuilt and loaded the assemblies/)
    },
    {
      onMessage: (request, _helpers, socket) => {
        requests.push(request)
        const respond = (body) =>
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ...body }) + '\n')
        if (request.type === 'request_recompile') {
          respond({ ok: true, message: 'recompile_started' })
          return true
        }
        if (request.type === 'get_compile_result') {
          respond({ ok: true, message: 'not_needed' })
          return true
        }
        if (request.type === 'get_reload_state') {
          reloadReads += 1
          // Baseline reads see serial 1; the follow-up compile advances it to 2.
          respond({
            ok: true,
            message: JSON.stringify({
              session_id: 'session',
              domain_generation: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              converged_serial: reloadReads <= 2 ? 1 : 2,
              is_compiling: false,
              is_updating: false,
            }),
          })
          return true
        }
        return undefined
      },
    },
  )
  assert.ok(reloadReads >= 4, 'settled with the advanced convergence serial')
})

test('a second recompile_in_progress after adopting is a failure, not a third adoption', async () => {
  const { recompile } = await import('../src/recompile.js')
  await withEditor(
    async () => {
      await assert.rejects(
        recompile({ projectRoot: PROJECT }, { convergeTimeoutMs: 20_000 }),
        /still reports another recompile in progress/,
      )
    },
    {
      onMessage: (request, _helpers, socket) => {
        const respond = (body) =>
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ...body }) + '\n')
        if (request.type === 'request_recompile') {
          respond({
            ok: false,
            error: 'recompile_in_progress; operation_id=op-a; Unity 重编译请求正在进行中。',
          })
          return true
        }
        if (request.type === 'get_compile_result') {
          respond({ ok: true, message: 'ok' })
          return true
        }
        return undefined
      },
    },
  )
})

test('a "Unity did not start compiling" answer fails immediately instead of polling to the ceiling', async () => {
  const started = Date.now()
  await withEditor(
    async () => {
      const result = await tools.unity_recompile.execute({ editor_status: 'editing' }, ctx())
      assert.equal(result.status, 'error')
      assert.match(result.text, /没有开始编译/)
    },
    {
      onMessage: (request, _helpers, socket) => {
        const respond = (body) =>
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ...body }) + '\n')
        if (request.type === 'request_recompile') {
          respond({ ok: true, message: 'recompile_started' })
          return true
        }
        if (request.type === 'get_compile_result') {
          respond({ ok: false, error: 'Unity 没有开始编译。未找到活动重编译请求。' })
          return true
        }
        return undefined
      },
    },
  )
  assert.ok(Date.now() - started < 5_000, 'a definite failure must not wait for the ceiling')
})

test('unity_recompile surfaces compile errors as diagnostics', async () => {
  await withEditor(
    async () => {
      const result = await tools.unity_recompile.execute({ editor_status: 'editing' }, ctx())
      assert.equal(result.status, 'error')
      assert.match(result.text, /CS1002: ; expected/)
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type === 'request_recompile') {
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'recompile_started' }) + '\n')
          return true
        }
        if (request.type !== 'get_compile_result') return undefined
        socket.write(
          JSON.stringify({ type: 'response', reply_to: request.id, ok: false, error: 'CS1002: ; expected' }) + '\n',
        )
        return true
      },
    },
  )
})

test('unity_recompile refuses while Unity plays', async () => {
  await withEditor(
    async () => {
      // The claim must agree with the live editor first, so claim `playing`:
      // the refusal then comes from the Edit-Mode requirement, not a mismatch.
      await assert.rejects(
        tools.unity_recompile.execute({ editor_status: 'playing' }, ctx()),
        /Recompilation requires Edit Mode/,
      )
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'status') return undefined
        socket.write(
          JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'playing|Assets/S.unity' }) + '\n',
        )
        return true
      },
    },
  )
})

test('unity_recompile rejects a stale editor_status argument', async () => {
  await withEditor(async () => {
    await assert.rejects(
      tools.unity_recompile.execute({ editor_status: 'playing' }, ctx()),
      /editor_status mismatch: you claimed "playing", but the actual editor status is "editing"/,
    )
  })
})

test('unity_asset read renders the snapshot and revision', async () => {
  await withEditor(
    async () => {
      const result = await tools.unity_asset.execute({ action: 'read', path: 'Assets/Config/Balance.asset' }, ctx())
      assert.equal(result.revision, 'live:revision-1')
      // `apply` is documented to take this snapshot; returning it is what makes
      // a revision-guarded edit possible without a second read.
      assert.equal(result.snapshot?.revision, 'live:revision-1')
      assert.equal(result.snapshot?.objects?.[0]?.object_id, '11400000')
      assert.match(result.text, /object_id 11400000 \(MySO\)/)
      assert.match(result.text, /m_Name \[string\] = "Balance"/)
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'asset_api') return undefined
        const body = JSON.parse(request.message)
        assert.equal(body.action, 'read')
        socket.write(
          JSON.stringify({
            type: 'response',
            reply_to: request.id,
            ok: true,
            message: JSON.stringify({
              revision: 'live:revision-1',
              path: 'Assets/Config/Balance.asset',
              objects: [{ object_id: '11400000', class_id: 114, root_type: 'MySO', fields: [] }],
              fields: [
                { property_path: 'm_Name', kind: 'string', value: 'Balance' },
                { property_path: 'maxHealth', kind: 'integer', value: 100 },
              ],
              diagnostics: [],
            }),
          }) + '\n',
        )
        return true
      },
    },
  )
})

test('unity_asset apply sends a revision-guarded batch in one edit session', async () => {
  const seen = []
  const snapshot = {
    revision: 'live:revision-1',
    path: 'Assets/Config/Balance.asset',
    objects: [
      {
        object_id: '11400000',
        class_id: 114,
        root_type: 'MySO',
        fields: [{ property_path: 'maxHealth', kind: 'integer', value: 100 }],
      },
    ],
    fields: [{ property_path: 'maxHealth', kind: 'integer', value: 100 }],
  }
  await withEditor(
    async () => {
      const result = await tools.unity_asset.execute(
        {
          action: 'apply',
          request_editor_status: 'editing',
          path: snapshot.path,
          snapshot,
          edits: [
            { operation: { op: 'set', object_id: '11400000', property_path: 'maxHealth', value: 120 } },
            { operation: { op: 'array_remove', object_id: '11400000', property_path: 'values.Array', index: 1 } },
          ],
        },
        ctx(),
      )
      assert.match(result.text, /Applied 2 operations?\(s\) to 1 asset file\(s\)/)
      assert.match(result.text, /Undo token/)
      // The token must come back as data: `action: "undo"` takes exactly this
      // object, and scraping it out of the rendered text is not the contract.
      assert.equal(result.undo?.kind, 'asset')
      assert.equal(result.undo?.files?.length, 1)
      const order = seen.map((item) => item.type)
      assert.ok(order.indexOf('begin_edit_session') < order.indexOf('asset_api'))
      assert.ok(order.indexOf('end_edit_session') > order.indexOf('asset_api'))
    },
    {
      onMessage: (request) => {
        if (['begin_edit_session', 'asset_api', 'end_edit_session'].includes(request.type)) seen.push(request)
        return undefined
      },
      onResponse: undefined,
    },
  )
})

test('unity_asset apply refuses a changed revision before sending', async () => {
  const sent = []
  await withEditor(
    async () => {
      await assert.rejects(
        tools.unity_asset.execute(
          {
            action: 'apply',
            request_editor_status: 'editing',
            snapshot: { revision: 'live:old', path: 'Assets/Config/Balance.asset', objects: [], fields: [] },
            expected_revision: 'live:new',
            edits: [{ operation: { op: 'set', object_id: '1', property_path: 'm_Name', value: 'x' } }],
          },
          ctx(),
        ),
        /changed since the snapshot/,
      )
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'asset_api') return undefined
        sent.push(JSON.parse(request.message))
        socket.write(
          JSON.stringify({
            type: 'response',
            reply_to: request.id,
            ok: true,
            message: JSON.stringify({ revision: 'live:new', path: 'Assets/Config/Balance.asset', objects: [], fields: [] }),
          }) + '\n',
        )
        return true
      },
    },
  )
  assert.ok(sent.every((body) => body.action === 'read'), 'no apply was sent')
})

test('unity_asset undo falls back to the pre-apply file when Unity rewrote the asset as binary', async () => {
  const assetPath = 'Assets/Config/Fog.asset'
  mkdirSync(join(PROJECT, 'Assets/Config'), { recursive: true })
  writeFileSync(join(PROJECT, assetPath), '%YAML 1.1\n--- !u!114 &1\nMonoBehaviour:\n  m_Name: Fog\n', 'utf8')
  const snapshot = {
    revision: 'live:rev-1',
    path: assetPath,
    objects: [],
    fields: [{ property_path: 'm_Name', kind: 'string', value: 'Fog' }],
  }
  let reads = 0
  let reloads = 0
  let applied = false
  await withEditor(
    async () => {
      const apply = await tools.unity_asset.execute(
        {
          action: 'apply',
          request_editor_status: 'editing',
          snapshot,
          edits: [{ operation: { op: 'set', object_id: '1', property_path: 'm_Name', value: 'Fog2' } }],
        },
        ctx(),
      )
      const token = JSON.parse(/Undo token .*: (\{.*\})/.exec(apply.text)[1])
      assert.equal(token.backups?.length, 1, 'apply recorded a pre-apply backup')
      // A Force Binary project rewrites the asset right after the apply.
      writeFileSync(join(PROJECT, assetPath), Buffer.from([0x01, 0x02, 0x03]))
      const undo = await tools.unity_asset.execute(
        { action: 'undo', undo: token, request_editor_status: 'editing' },
        ctx(),
      )
      assert.match(undo.text, /Restored 1 file\(s\)/)
      assert.match(readFileSync(join(PROJECT, assetPath), 'utf8'), /m_Name: Fog/)
      assert.ok(reloads >= 1, 'the restored file was re-imported')
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'asset_api') return undefined
        const body = JSON.parse(request.message)
        const respond = (payload) =>
          socket.write(
            JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: JSON.stringify(payload) }) + '\n',
          )
        if (body.action === 'read') {
          reads += 1
          if (!applied) {
            respond(snapshot)
            return true
          }
          socket.write(
            JSON.stringify({
              type: 'response',
              reply_to: request.id,
              ok: false,
              error: 'unsupported_capability: asset is not Unity text YAML',
            }) + '\n',
          )
          return true
        }
        if (body.action === 'apply_batch') {
          applied = true
          respond({ applied: true, persisted: true, transaction_id: 'tx-1' })
          return true
        }
        if (body.action === 'disk_reload') {
          reloads += 1
          respond({ imported: body.paths ?? [], reloaded_scenes: [], stale: [] })
          return true
        }
        return undefined
      },
    },
  )
})

test('unity_asset undo inverts the recorded operations', async () => {
  const batches = []
  const snapshot = {
    revision: 'live:revision-1',
    path: 'Assets/Config/Balance.asset',
    objects: [],
    fields: [
      { property_path: 'maxHealth', kind: 'integer', value: 100 },
      { property_path: 'npcIds.Array', kind: 'array', value: ['a', 'b', 'c'] },
    ],
  }
  // A read returns deep, detached JSON (as over the wire); the fake mutates
  // its own copy after an apply.
  const readSnapshot = () => JSON.parse(JSON.stringify(snapshot))
  await withEditor(
    async () => {
      const apply = await tools.unity_asset.execute(
        {
          action: 'apply',
          request_editor_status: 'editing',
          snapshot,
          edits: [
            { operation: { op: 'set', object_id: '1', property_path: 'maxHealth', value: 150 } },
            { operation: { op: 'array_remove', object_id: '1', property_path: 'npcIds.Array', index: 1 } },
          ],
        },
        ctx(),
      )
      const token = JSON.parse(/Undo token .*: (\{.*\})/.exec(apply.text)[1])
      const undo = await tools.unity_asset.execute({ action: 'undo', undo: token, request_editor_status: 'editing' }, ctx())
      assert.match(undo.text, /Undid 2 operation\(s\)/)
      const invert = batches.at(-1).entries[0].operations
      assert.deepEqual(invert[0], { op: 'set', object_id: '1', property_path: 'maxHealth', value_json: '100' })
      assert.equal(invert[1].op, 'array_insert')
      assert.equal(invert[1].index, 1)
      // The whole previous array is restored (the asset API has no splice).
      assert.equal(invert[1].value_json, '["a","b","c"]')
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type !== 'asset_api') return undefined
        const body = JSON.parse(request.message)
        if (body.action === 'apply_batch') {
          batches.push(body)
          snapshot.revision = `live:after-${batches.length}`
          snapshot.fields = [
            { property_path: 'maxHealth', kind: 'integer', value: 150 },
            { property_path: 'npcIds.Array', kind: 'array', value: ['a', 'c'] },
          ]
          socket.write(
            JSON.stringify({
              type: 'response',
              reply_to: request.id,
              ok: true,
              message: JSON.stringify({ applied: true, persisted: true, transaction_id: 'tx-1' }),
            }) + '\n',
          )
        } else {
          socket.write(
            JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: JSON.stringify(readSnapshot()) }) + '\n',
          )
        }
        return true
      },
    },
  )
})

test('unity_scene search / get / set run through the bridge', async () => {
  const requests = []
  await withEditor(
    async () => {
      const search = await tools.unity_scene.execute({ action: 'search', query: 'Player' }, ctx())
      assert.match(search.text, /1 scene object\(s\) matched "Player"/)
      assert.match(search.text, /Assets\/Scenes\/Main\.unity :: Root\/Player/)

      const get = await tools.unity_scene.execute(
        { action: 'get', scene_path: 'Assets/Scenes/Main.unity', object_path: 'Root/Player' },
        ctx(),
      )
      assert.match(get.text, /Local Position \(Vector3\)/)
      assert.match(get.text, /Text \(string\) = "Hello"/)

      const set = await tools.unity_scene.execute(
        {
          action: 'set',
          scene_path: 'Assets/Scenes/Main.unity',
          object_path: 'Root/Player',
          component_type: 'Transform',
          property_path: 'm_LocalPosition',
          operation: { op: 'set', value: '0,1,0' },
        },
        ctx(),
      )
      assert.match(set.text, /Set Transform\.m_LocalPosition on Root\/Player in Assets\/Scenes\/Main\.unity/)
      const execute = requests.find((item) => item.type === 'execute_code')
      assert.ok(execute, 'the scene set ran as an execute_code snippet')
      assert.match(execute.message, /\/\/__LOCUS_EXECUTION_ID__:/)
      assert.match(execute.message, /"Root\/Player"/)
    },
    { onMessage: recorder(requests) },
  )
})

test('unity_asset refuses to write without declaring the editor status', async () => {
  // `apply`/`undo` save asset files and re-import them. Upstream's equivalent
  // write path (unity_execute with readonly=false) requires
  // request_editor_status, so the bridge's asset writer cannot be laxer.
  const requests = []
  await withEditor(
    async () => {
      await assert.rejects(
        tools.unity_asset.execute(
          {
            action: 'apply',
            path: 'Assets/Config/Balance.asset',
            snapshot: { revision: 'live:r1', path: 'Assets/Config/Balance.asset', objects: [], fields: [] },
            edits: [{ operation: { op: 'set', object_id: '1', property_path: 'maxHealth', value: 1 } }],
          },
          ctx(),
        ),
        /writes asset files, so request_editor_status is required/,
      )
      await assert.rejects(
        tools.unity_asset.execute(
          { action: 'undo', undo: { kind: 'asset', files: [{ path: 'Assets/x.asset' }] } },
          ctx(),
        ),
        /writes asset files, so request_editor_status is required/,
      )
      // `read` and `reload` never write asset bytes, so neither needs the status.
      const read = await tools.unity_asset.execute(
        { action: 'read', path: 'Assets/Config/Balance.asset' },
        ctx(),
      )
      assert.ok(read.text.length > 0)
      assert.equal(requests.some((item) => item.type === 'begin_edit_session'), false)
    },
    { onMessage: recorder(requests) },
  )
})

test('unity_asset refuses a write claimed in the wrong editor status', async () => {
  const requests = []
  await withEditor(
    async () => {
      await assert.rejects(
        tools.unity_asset.execute(
          {
            action: 'apply',
            request_editor_status: 'playing',
            path: 'Assets/Config/Balance.asset',
            snapshot: { revision: 'live:r1', path: 'Assets/Config/Balance.asset', objects: [], fields: [] },
            edits: [{ operation: { op: 'set', object_id: '1', property_path: 'maxHealth', value: 1 } }],
          },
          ctx(),
        ),
        /Unity Editor status is "editing". This call requires "playing"/,
      )
      assert.equal(requests.some((item) => item.type === 'begin_edit_session'), false)
    },
    { onMessage: recorder(requests) },
  )
})

test('unity_scene undo is gated on the editor status like the batch it reverts', async () => {
  const requests = []
  await withEditor(
    async () => {
      await assert.rejects(
        tools.unity_scene.execute(
          {
            action: 'undo',
            request_editor_status: 'playing',
            undo: { writes: [{ scene_path: 'Assets/S.unity', object_path: 'A', property_path: 'm_X' }] },
          },
          ctx(),
        ),
        /Unity Editor status is "editing". This call requires "playing"/,
      )
      assert.equal(requests.some((item) => item.type === 'execute_code'), false)
    },
    { onMessage: recorder(requests) },
  )
})

test('writing tools advertise which actions write and require the editor status', () => {
  // Upstream keeps reads and writes on separate tools (`unity_yaml_read` etc. vs
  // `unity_execute` with readonly=false). These callers merged them into one
  // tool per resource, so the schema has to carry what the split used to say:
  // which actions write, and which argument a write must supply.
  const asset = tools.unity_asset.parameters
  assert.match(asset.action.description, /`read` only observes/)
  assert.match(asset.action.description, /`apply` and `undo` are WRITES/)
  assert.equal(asset.request_editor_status.type, 'string')
  assert.deepEqual(asset.request_editor_status.enum, ['editing', 'playing', 'playing_paused'])
  assert.equal(Object.hasOwn(asset.request_editor_status, 'default'), false)
  assert.equal(asset.request_editor_status.required, undefined)

  const scene = tools.unity_scene.parameters
  assert.match(scene.action.description, /`set`, `batch` and `undo` are WRITES/)
  assert.match(scene.request_editor_status.description, /writing actions \(`set`, `batch`, `undo`\)/)

  const testTool = tools.unity_test
  assert.match(testTool.description, /`list` only observes/)
  assert.match(testTool.description, /`run` is a WRITE-like action/)
})

test('unity_scene validates its arguments before touching the editor', async () => {
  await withEditor(async () => {
    await assert.rejects(tools.unity_scene.execute({ action: 'search' }, ctx()), /query is required/)
    await assert.rejects(tools.unity_scene.execute({ action: 'get', scene_path: 'x' }, ctx()), /object_path is required/)
    await assert.rejects(
      tools.unity_scene.execute(
        { action: 'set', scene_path: 'Assets/S.unity', object_path: 'A', component_type: 'Transform', property_path: 'm_X', operation: { op: 'nope' } },
        ctx(),
      ),
      /not supported/,
    )
    await assert.rejects(tools.unity_scene.execute({ action: 'delete' }, ctx()), /action must be one of search, get, set/)
  })
})

test('unity_status reports the reload state of a connected editor', async () => {
  await withEditor(async () => {
    const result = await tools.unity_status.execute({}, ctx())
    assert.match(result.text, /Reload state: converged serial 3/)
  })
})

test('scene set passes a string value through as plain text, not JSON', () => {
  // `WriteValue` reads scalars with Convert.*, so a JSON-quoted string stored
  // the quotes in the scene ("Hello World" with literal quotation marks).
  const body = sceneSetCode({
    scenePath: 'Assets/S.unity',
    objectPath: 'A',
    componentType: 'TextMesh',
    propertyPath: 'm_Text',
    op: 'set',
    value: 'Hello World',
  })
  const raw = /var raw = (.+);/.exec(body)
  assert.ok(raw, 'the snippet binds the encoded value to `raw`')
  // The C# literal must evaluate to the bare text.
  assert.equal(JSON.parse(raw[1]), 'Hello World')

  // A number keeps a form Convert.ToInt64/ToSingle accepts unchanged.
  const numeric = sceneSetCode({
    scenePath: 'Assets/S.unity',
    objectPath: 'A',
    componentType: 'Camera',
    propertyPath: 'm_ClearFlags',
    op: 'set',
    value: 2,
  })
  assert.equal(JSON.parse(/var raw = (.+);/.exec(numeric)[1]), '2')
})

test('unity_recompile requires editor_status and validates its enum', async () => {
  // Upstream `unity_recompile` (tool/builtins/unity.rs) makes the claim required
  // and restricted to the four canonical values, so a caller never reaches Unity
  // without having stated what it believes the editor state to be.
  await withEditor(async () => {
    await assert.rejects(
      tools.unity_recompile.execute({}, ctx()),
      /Missing required parameter: editor_status\..*disconnected \| editing \| playing \| playing_paused/s,
    )
    await assert.rejects(
      tools.unity_recompile.execute({ editor_status: 'safe_mode' }, ctx()),
      /Invalid editor_status: "safe_mode"\. Allowed values: disconnected \| editing \| playing \| playing_paused/,
    )
    // An empty string is "missing", not "invalid": that is what a model emits
    // when it has no status to report.
    await assert.rejects(tools.unity_recompile.execute({ editor_status: '   ' }, ctx()), /Missing required parameter/)
  })
})

test('unity_recompile refuses a disconnected claim after the live check', async () => {
  // Upstream compares the claim with the live status BEFORE rejecting
  // `disconnected`, so an editor that is actually up but was claimed down reads
  // as a mismatch rather than as "the editor is gone".
  await withEditor(async () => {
    await assert.rejects(
      tools.unity_recompile.execute({ editor_status: 'disconnected' }, ctx()),
      /editor_status mismatch: you claimed "disconnected", but the actual editor status is "editing"/,
    )
  })
})

test('unity_recompile advertises editor_status as a required four-value enum', () => {
  const spec = tools.unity_recompile.parameters.editor_status
  assert.deepEqual(spec.enum, ['disconnected', 'editing', 'playing', 'playing_paused'])
  assert.equal(spec.required, true)
})

test('unity_execute advertises readonly as a required, defaultless declaration', () => {
  // Upstream `unity_execute.json` lists `readonly` in `parameters.required`
  // with no default: the caller has to say whether the snippet writes. The
  // authored form must carry no `default`, or a model could omit the decision
  // and have the schema answer it.
  const spec = tools.unity_execute.parameters.readonly
  assert.equal(spec.type, 'boolean')
  assert.equal(spec.required, true)
  assert.equal(Object.hasOwn(spec, 'default'), false)
  assert.match(spec.description, /skip the bridge edit session/)
  // The old wording described a "recording mode" that does not exist.
  assert.doesNotMatch(tools.unity_execute.description, /recording mode/)
})

test('a recompile start-ack timeout reconciles the persisted state instead of failing', async () => {
  // Observed live: `request_recompile` is queued behind the very compile it asks
  // for (or an AssetDatabase refresh), so the reply can time out while a compile
  // is genuinely running. Upstream `request_recompile_and_wait_for_start` gives
  // up after 90s and returns `Unconfirmed`, then reconciles through
  // `get_compile_result`; reporting a hard failure here threw away real work.
  const { recompile } = await import('../src/recompile.js')
  const requests = []
  await withEditor(
    async ({ client }) => {
      const result = await recompile(
        { projectRoot: PROJECT },
        {
          signal: new AbortController().signal,
          startTimeoutMs: 300,
          convergeTimeoutMs: 10_000,
        },
      )
      assert.equal(result.status, 'ok')
      assert.ok(
        requests.some((item) => item.type === 'get_compile_result'),
        'fell back to polling the persisted compile result',
      )
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type === 'status') {
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'editing|Assets/Scenes/Level.unity' }) + '\n')
          return true
        }
        if (request.type === 'get_compile_result') {
          requests.push(request)
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: 'ok' }) + '\n')
          return true
        }
        if (request.type === 'request_recompile') {
          requests.push(request)
          // Never answer: the start acknowledgement times out.
          return true
        }
        return undefined
      },
    },
  )
})

test('a reload that never answers counts as no progress, not as a busy editor', async () => {
  // Upstream 0.9.2: a busy editor is waited out, but "three minutes without a
  // response" must still fail. `managed_reloading` is not an answer about the
  // compile, so it must not refresh the progress clock.
  const { recompile } = await import('../src/recompile.js')
  const started = Date.now()
  await withEditor(
    async () => {
      await assert.rejects(
        recompile(
          { projectRoot: PROJECT },
          { startTimeoutMs: 300, progressTimeoutMs: 400, convergeTimeoutMs: 10_000 },
        ),
        /did not converge/,
      )
    },
    {
      onMessage: (request, _helpers, socket) => {
        if (request.type === 'request_recompile') return true // never answered: start ack times out
        if (request.type === 'get_compile_result') {
          socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: false, error: 'managed_reloading' }) + '\n')
          return true
        }
        return undefined
      },
    },
  )
  assert.ok(Date.now() - started < 10_000, 'gave up on the silent editor instead of waiting for the ceiling')
})

test('the converge loop honours its budget even when reconnects keep failing', async () => {
  // Live: a finished compile kept the loop alive for ~287s because one
  // iteration could spend ~76s inside getClient (5 attempts x 15s timeout) with
  // the deadline only checked between iterations. The budget must bound each
  // reconnect, not just the loop condition.
  const { recompile } = await import('../src/recompile.js')
  const started = Date.now()
  await assert.rejects(
    recompile(
      { projectRoot: PROJECT, pipe: join(PROJECT, 'Library', 'Locus', 'no-such.sock') },
      { convergeTimeoutMs: 1_500, startTimeoutMs: 500 },
    ),
    /not connected|timed out|did not converge/i,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 20_000, `must give up near its budget, took ${elapsed}ms`)
})

// ── unity_lock：上游契约（reason 必填、timeout 1..900） ────────────────────

test('unity_lock requires a reason before acquiring', async () => {
  const result = await tools.unity_lock.execute({ action: 'acquire', owner: 'agent-a' }, ctx())
  assert.match(result.text, /^Error: reason is required/)
  assert.equal(result.acquired, false)
})

test('unity_lock rejects an out-of-range timeout instead of clamping it', async () => {
  for (const timeout_seconds of [0, 901, 1.5]) {
    const result = await tools.unity_lock.execute(
      { action: 'acquire', owner: 'agent-a', reason: 'probe', timeout_seconds },
      ctx(),
    )
    assert.match(result.text, /timeout_seconds must be an integer from 1 to 900/)
  }
})

test('unity_lock acquires and releases with a reason', async () => {
  const acquired = await tools.unity_lock.execute(
    { action: 'acquire', owner: 'agent-a', reason: 'play-mode probe' },
    ctx(),
  )
  assert.equal(acquired.acquired, true)
  assert.match(acquired.path, /session-lock\.json$/)
  const released = await tools.unity_release.execute({ owner: 'agent-a' }, ctx())
  assert.equal(released.released, true)
})

// ── unity_yaml_search：live 无 scope 是全工程磁盘搜索，不是参数错误 ────────

test('unity_status surfaces a payload version mismatch while connected', async () => {
  const packageRoot = join(PROJECT, 'Packages', 'com.farlocus.locus')
  mkdirSync(packageRoot, { recursive: true })
  writeFileSync(
    join(packageRoot, 'package.json'),
    JSON.stringify({ name: 'com.farlocus.locus', version: '0.0.3' }),
  )
  try {
    await withEditor(async () => {
      const result = await tools.unity_status.execute({}, ctx())
      assert.equal(result.connected, true)
      // The declaration is plugin-level, so a connected editor must still say
      // that its Locus package is not the one this build declares.
      assert.match(result.text, /The project has Locus 0\.0\.3/)
      assert.match(result.text, /locus\.payload\.version/)
    })
  } finally {
    rmSync(packageRoot, { recursive: true, force: true })
  }
})

test('unity_yaml_search with source "live" and no scope searches disk', async () => {
  const result = await tools.unity_yaml_search.execute(
    { query: 'nothing-matches-this', source: 'live', limit: 5 },
    ctx(),
  )
  assert.doesNotMatch(result.text, /a path is required/)
  assert.deepEqual(result.matches, [])
  // Whatever the fixture tree holds is searched on disk; the point is that the
  // call answers instead of failing on the missing scene scope.
  assert.ok(result.scanned >= 0)
})

// ── settings switches must actually control the features ──────────────────

test('unity_offline_docs refuses import while its Settings switch is off', async () => {
  const { saveSettings } = await import('../src/settings.js')
  saveSettings({ preferences: { offlineDocs: false } })
  try {
    const result = await tools.unity_offline_docs.execute({ action: 'import' }, ctx())
    assert.equal(result.state, 'disabled')
    assert.match(result.text, /switched off in Settings/)
  } finally {
    saveSettings({ preferences: { offlineDocs: true } })
  }
})

/** A wire-shaped health report a Windows broker would send. */
const HEALTHY_REPORT = {
  pid: 4242,
  processPath: 'C:/Program Files/Unity/Editor/Unity.exe',
  managedState: 'ready',
  editorStatus: 'editing|Assets/Scenes/Main.unity',
  mainThreadHeartbeatSeq: 120,
  heartbeatAgeMs: 40,
  supported: true,
  unresponsive: false,
  cpuPercent: 3.5,
  liveness: { supported: true, state: 'alive', zombie: false },
  tiers: {
    t2: { supported: true, platform: 'win32', reason: null, windowMs: 1_000 },
    t3: { supported: true, state: 'alive', zombie: false },
  },
  notes: [],
  stackSupport: { platform: 'win32', supported: true },
  backgroundHook: {
    enabled: true,
    supported: true,
    state: 'patched',
    patched: true,
    symbolCount: 2,
    processId: 4242,
    error: null,
  },
}

test('unity_status reconciles the background hook with the Settings switch', async () => {
  const { saveSettings } = await import('../src/settings.js')
  saveSettings({ preferences: { backgroundHook: false } })
  const requests = []
  try {
    await withEditor(
      async () => {
        await tools.unity_status.execute({}, ctx())
        const flip = requests.find((request) => request.type === 'dsh_set_background_hook')
        assert.ok(flip, 'a status read must apply the stored preference')
        assert.equal(flip.message, '0', 'the switch is off, so the hook is disabled')
      },
      {
        onMessage: (request, _helpers, socket) => {
          if (request.type === 'dsh_health') {
            requests.push({ type: request.type })
            socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: JSON.stringify(HEALTHY_REPORT) }) + '\n')
            return true
          }
          if (request.type === 'dsh_set_background_hook') {
            requests.push({ type: request.type, message: request.message })
            socket.write(
              JSON.stringify({
                type: 'response',
                reply_to: request.id,
                ok: true,
                message: JSON.stringify({ ...HEALTHY_REPORT.backgroundHook, enabled: false, patched: false, state: 'unpatched' }),
              }) + '\n',
            )
            return true
          }
          return undefined
        },
      },
    )
  } finally {
    saveSettings({ preferences: { backgroundHook: true } })
  }
})

test('unity_status does not flip the hook when it already matches', async () => {
  const { saveSettings } = await import('../src/settings.js')
  saveSettings({ preferences: { backgroundHook: true } })
  const requests = []
  try {
    await withEditor(
      async () => {
        await tools.unity_status.execute({}, ctx())
        assert.equal(requests.filter((request) => request.type === 'dsh_set_background_hook').length, 0)
      },
      {
        onMessage: (request, _helpers, socket) => {
          if (request.type === 'dsh_health') {
            requests.push({ type: request.type })
            socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ok: true, message: JSON.stringify(HEALTHY_REPORT) }) + '\n')
            return true
          }
          return undefined
        },
      },
    )
  } finally {
    saveSettings({ preferences: { backgroundHook: true } })
  }
})
