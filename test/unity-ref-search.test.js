import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { refSearch } from '../src/unity-ref-search.js'

const ROOT = mkdtempSync(join(tmpdir(), 'locus-ref-search-'))
mkdirSync(join(ROOT, 'Assets'), { recursive: true })
mkdirSync(join(ROOT, 'ProjectSettings'), { recursive: true })
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }))

const GUID_PLAYER = '0123456789abcdef0123456789abcdef'
const GUID_OTHER = 'fedcba9876543210fedcba9876543210'

function asset(rel, guid, body = '') {
  writeFileSync(join(ROOT, rel), body)
  writeFileSync(join(ROOT, `${rel}.meta`), `fileFormatVersion: 2\nguid: ${guid}\n${body}`)
}

asset('Assets/Player.prefab', GUID_PLAYER, '%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Player\n')
asset('Assets/Other.prefab', GUID_OTHER, '%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Other\n')

test('references report incoming usages grouped by asset', async () => {
  const result = await refSearch(
    ROOT,
    { assetPath: 'Assets/Player.prefab', direction: 'references' },
    {
      incoming: () => ({
        available: true,
        edges: [
          {
            sourcePath: 'Assets/Other.prefab',
            sourceGuid: GUID_OTHER,
            sourceType: 'prefab',
            targetPath: 'Assets/Player.prefab',
            targetGuid: GUID_PLAYER,
            refPath: 'Root/Other (PlayerRef)',
          },
        ],
      }),
      outgoing: () => ({ available: true, edges: [] }),
    },
  )
  assert.match(result.text, /references to/)
  assert.match(result.text, /Assets\/Other\.prefab/)
})

test('a missing asset is a readable error, not a stack trace', async () => {
  const result = await refSearch(ROOT, { assetPath: 'Assets/Nope.prefab', direction: 'dependencies' })
  assert.match(result.text, /^Error: Asset not found/)
})

test('an invalid direction is refused before any lookup', async () => {
  const result = await refSearch(ROOT, { assetPath: 'Assets/Player.prefab', direction: 'sideways' })
  assert.match(result.text, /direction/)
})

test('depth walks through intermediates and reports the level', async () => {
  const edges = [
    {
      sourcePath: 'Assets/A.prefab',
      sourceGuid: 'a',
      sourceType: 'prefab',
      targetPath: 'Assets/Player.prefab',
      targetGuid: GUID_PLAYER,
      refPath: 'Root/A',
    },
    {
      sourcePath: 'Assets/B.prefab',
      sourceGuid: 'b',
      sourceType: 'prefab',
      targetPath: 'Assets/A.prefab',
      targetGuid: 'a',
      refPath: 'Root/B',
    },
  ]
  const result = await refSearch(
    ROOT,
    { assetPath: 'Assets/Player.prefab', direction: 'references', maxDepth: 2 },
    { incoming: () => ({ available: true, edges }), outgoing: () => ({ available: true, edges: [] }) },
  )
  assert.match(result.text, /Assets\/A\.prefab/)
  assert.match(result.text, /Assets\/B\.prefab/)
})

test('type_filter keeps matching types and refuses unknown names', async () => {
  const edges = [
    {
      sourcePath: 'Assets/A.prefab',
      sourceGuid: 'a',
      sourceType: 'prefab',
      targetPath: 'Assets/Player.prefab',
      targetGuid: GUID_PLAYER,
      refPath: 'Root/A',
    },
  ]
  const kept = await refSearch(
    ROOT,
    { assetPath: 'Assets/Player.prefab', direction: 'references', typeFilter: 'prefab' },
    { incoming: () => ({ available: true, edges }), outgoing: () => ({ available: true, edges: [] }) },
  )
  assert.match(kept.text, /Assets\/A\.prefab/)
  const refused = await refSearch(ROOT, {
    assetPath: 'Assets/Player.prefab',
    direction: 'references',
    typeFilter: 'no_such_type',
  })
  assert.match(refused.text, /Unknown type 'no_such_type'/)
})
