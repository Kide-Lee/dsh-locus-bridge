import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocusClient } from '../src/locus-client.js'
import { __resetPoolForTest, __setClientForTest, shutdownPool } from '../src/client-pool.js'
import { resolvePipeName } from '../src/pipe-name.js'
import { startFakeBroker } from './fake-broker.js'
import {
  TYPE_INDEX_REL_PATH,
  buildIndex,
  ensureTypeIndex,
  readTypeIndexCache,
} from '../src/unity-type-index.js'

const PROJECT = mkdtempSync(join(tmpdir(), 'locus-type-index-'))
mkdirSync(join(PROJECT, 'Assets'), { recursive: true })
mkdirSync(join(PROJECT, 'ProjectSettings'), { recursive: true })
process.on('exit', () => rmSync(PROJECT, { recursive: true, force: true }))

const TYPES = [
  { simpleName: 'PlayerController', ns: 'Game', fullName: 'Game.PlayerController', assembly: 'Assembly-CSharp' },
  { simpleName: 'PlayerController', ns: 'Game.Debug', fullName: 'Game.Debug.PlayerController', assembly: 'Assembly-CSharp-Editor' },
  { simpleName: 'Transform', ns: 'UnityEngine', fullName: 'UnityEngine.Transform', assembly: 'UnityEngine.CoreModule' },
]

async function withBroker(fn, { fingerprint = 'fp-1', types = TYPES } = {}) {
  const calls = { fingerprint: 0, export: 0 }
  const broker = await startFakeBroker({
    onMessage(request, _helpers, socket) {
      const respond = (body) =>
        socket.write(JSON.stringify({ type: 'response', reply_to: request.id, ...body }) + '\n')
      if (request.type === 'export_type_index_fingerprint') {
        calls.fingerprint += 1
        respond({ ok: true, message: JSON.stringify({ fingerprint }) })
        return true
      }
      if (request.type === 'export_type_index') {
        calls.export += 1
        respond({ ok: true, message: JSON.stringify({ fingerprint, types }) })
        return true
      }
      return undefined
    },
  })
  const client = new LocusClient({ pipe: 'fake-type-index', stream: broker.stream })
  await client.connect()
  __resetPoolForTest()
  __setClientForTest(resolvePipeName({ projectRoot: PROJECT }), client)
  try {
    return await fn({ calls, broker })
  } finally {
    await shutdownPool()
    __resetPoolForTest()
    await broker.close()
  }
}

test('ensureTypeIndex exports once and then trusts the fingerprint', async () => {
  const target = { projectRoot: PROJECT }
  await withBroker(async ({ calls }) => {
    const first = await ensureTypeIndex(target)
    assert.equal(first.refreshed, true)
    assert.equal(first.index.types.length, 3)
    assert.equal(calls.export, 1)
    assert.ok(readTypeIndexCache(PROJECT), 'the export was cached')

    const second = await ensureTypeIndex(target)
    assert.equal(second.refreshed, false)
    assert.equal(calls.export, 1, 'an unchanged fingerprint does not re-export')
    // The first call had no cache and exported directly; only the second call
    // asks for the fingerprint.
    assert.equal(calls.fingerprint, 1)
  })
})

test('ensureTypeIndex re-exports when the fingerprint moved', async () => {
  const target = { projectRoot: PROJECT }
  rmSync(join(PROJECT, TYPE_INDEX_REL_PATH), { force: true })
  await withBroker(async ({ calls }) => {
    await ensureTypeIndex(target)
    assert.equal(calls.export, 1)
  })
  await withBroker(
    async ({ calls }) => {
      const result = await ensureTypeIndex(target)
      assert.equal(result.refreshed, true)
      assert.equal(calls.export, 1, 'a new fingerprint re-exports')
      assert.equal(result.index.fingerprint, 'fp-2')
    },
    { fingerprint: 'fp-2' },
  )
})

test('an offline editor still serves the last exported index', async () => {
  const target = { projectRoot: PROJECT }
  // Seed a cache, then run with a broker that refuses the fingerprint request.
  await withBroker(async () => {
    await ensureTypeIndex(target)
  })
  const broker = await startFakeBroker({
    onMessage(request, _helpers, socket) {
      if (request.type === 'export_type_index_fingerprint') {
        socket.write(
          JSON.stringify({ type: 'response', reply_to: request.id, ok: false, error: 'managed_reloading' }) + '\n',
        )
        return true
      }
      return undefined
    },
  })
  const client = new LocusClient({ pipe: 'fake-type-index-offline', stream: broker.stream })
  await client.connect()
  __resetPoolForTest()
  __setClientForTest(resolvePipeName({ projectRoot: PROJECT }), client)
  try {
    const result = await ensureTypeIndex(target)
    assert.equal(result.refreshed, false)
    assert.equal(result.stale, true)
    assert.equal(result.index.types.length, 3)
  } finally {
    await shutdownPool()
    __resetPoolForTest()
    await broker.close()
  }
})

test('resolve reports ambiguity instead of silently picking a type', () => {
  const index = buildIndex({ fingerprint: 'fp', types: TYPES, exportedAtMs: 1 })
  const ambiguous = index.resolve('PlayerController')
  assert.equal(ambiguous.ambiguous, true)
  assert.deepEqual(
    ambiguous.candidates.map((candidate) => candidate.assembly),
    ['Assembly-CSharp', 'Assembly-CSharp-Editor'],
  )
  const unique = index.resolve('Transform')
  assert.equal(unique.ambiguous, false)
  assert.equal(unique.candidates[0].fullName, 'UnityEngine.Transform')
  assert.deepEqual(index.resolve('Missing').candidates, [])
})

test('the cache file uses the upstream schema and path', async () => {
  const target = { projectRoot: PROJECT }
  await withBroker(async () => {
    await ensureTypeIndex(target)
  })
  const raw = JSON.parse(readFileSync(join(PROJECT, TYPE_INDEX_REL_PATH), 'utf8'))
  assert.equal(raw.version, 2)
  assert.equal(raw.fingerprint, 'fp-1')
  assert.equal(typeof raw.exportedAtMs, 'number')
  assert.ok(Array.isArray(raw.types))
  assert.equal(raw.types[0].simpleName, 'PlayerController')
})
