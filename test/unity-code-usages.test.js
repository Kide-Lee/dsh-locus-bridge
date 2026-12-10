import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { codeUsages } from '../src/unity-code-usages.js'

const ROOT = mkdtempSync(join(tmpdir(), 'locus-code-usages-'))
mkdirSync(join(ROOT, 'Assets'), { recursive: true })
mkdirSync(join(ROOT, 'ProjectSettings'), { recursive: true })
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }))

const GUID_PLAYER = '0123456789abcdef0123456789abcdef'

writeFileSync(join(ROOT, 'Assets/PlayerController.cs'), 'public class PlayerController : MonoBehaviour {}\n')
writeFileSync(
  join(ROOT, 'Assets/PlayerController.cs.meta'),
  `fileFormatVersion: 2\nguid: ${GUID_PLAYER}\n`,
)
writeFileSync(
  join(ROOT, 'Assets/Scene.unity'),
  `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &100
GameObject:
  m_ObjectHideFlags: 0
  m_Name: Player
--- !u!114 &200
MonoBehaviour:
  m_GameObject: {fileID: 100}
  m_Script: {fileID: 11500000, guid: ${GUID_PLAYER}, type: 3}
  speed: 5
`,
)

const incomingWithScene = () => ({
  available: true,
  edges: [{ sourcePath: 'Assets/Scene.unity', sourceGuid: 'scene-guid' }],
})

test('without a member it reports component attach points', async () => {
  const result = await codeUsages(
    ROOT,
    { filePath: 'Assets/PlayerController.cs' },
    { incoming: incomingWithScene, scan: async () => ({ memberBindings: [] }) },
  )
  assert.match(result.text, /attach point/)
  assert.match(result.text, /Assets\/Scene\.unity/)
  assert.match(result.text, /component on GameObject 'Player'/)
})

test('with a member it finds the serialized field inside the script block', async () => {
  const result = await codeUsages(
    ROOT,
    { filePath: 'Assets/PlayerController.cs', member: 'speed' },
    { incoming: incomingWithScene, scan: async () => ({ memberBindings: [] }) },
  )
  assert.match(result.text, /speed/)
  assert.match(result.text, /serialized field/)
})

test('a script with no referencing asset says so instead of failing', async () => {
  const result = await codeUsages(
    ROOT,
    { filePath: 'Assets/PlayerController.cs' },
    { incoming: () => ({ available: true, edges: [] }), scan: async () => ({ memberBindings: [] }) },
  )
  assert.match(result.text, /No serialized usages/)
})

test('a missing script is a readable error', async () => {
  const result = await codeUsages(ROOT, { filePath: 'Assets/Nope.cs' })
  assert.match(result.text, /^Error: File not found/)
})

test('a non-C# file is refused with the expected path shape', async () => {
  const result = await codeUsages(ROOT, { filePath: 'Assets/PlayerController.cs.meta' })
  assert.match(result.text, /expects a \.cs script file/)
})
