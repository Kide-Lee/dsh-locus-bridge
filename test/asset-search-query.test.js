// The upstream `unity_asset_search` query DSL (`q` / `range` / `fields`) on top
// of this plugin's asset index.
//
// Two halves, because the two can break independently: the parser is checked
// against the grammar in `Locus/tools/unity_asset_search.json` (AND over
// predicates, OR inside a value, quoting, escaping, the type vocabulary), and
// the query is checked against a real index built the way a project builds one
// — a throwaway tree plus `scanAssets`, which writes
// `Library/Locus/asset-index.db` and then gets read back read-only.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { __resetAssetDbForTest } from '../src/asset-db.js'
import {
  MAX_QUERY_ROWS,
  normalizeQueryFields,
  parseAssetQuery,
  parseAssetRange,
  searchAssetsByQuery,
} from '../src/asset-search-query.js'

/** A 32-hex GUID made of one repeated digit, so a test reads at a glance. */
function guid(digit) {
  return String(digit).repeat(32)
}

/** Minimal Unity YAML: one GameObject plus one component carrying it. */
function prefabYaml(name, fileId) {
  return [
    '%YAML 1.1',
    '%TAG !u! tag:unity3d.com,2011:',
    `--- !u!1 &${fileId}`,
    'GameObject:',
    '  m_ObjectHideFlags: 0',
    `  m_Name: ${name}`,
    `--- !u!114 &${fileId + 1}`,
    'MonoBehaviour:',
    '  m_GameObject: {fileID: ' + fileId + '}',
    '  m_Enabled: 1',
    '',
  ].join('\n')
}

/**
 * One project covering every predicate the DSL can express: two same-stem
 * assets of different types, a name with a space, a nested folder, a sibling
 * folder whose prefix would be a false `under:` match, and one of each type
 * family that needs an alias.
 */
const FILES = [
  ['Assets/Audio/Hit.wav', '7', 'RIFF....'],
  ['Assets/Data/GameConfig.asset', 'b', '%YAML 1.1\n--- !u!114 &11400000\nMonoBehaviour:\n  m_Name: GameConfig\n'],
  ['Assets/Materials/Player.mat', '5', '%YAML 1.1\n--- !u!21 &2100000\nMaterial:\n  m_Name: Player\n'],
  ['Assets/Prefabs/Player.prefab', '1', prefabYaml('Player', 1000)],
  ['Assets/Prefabs/Point Light.prefab', '2', prefabYaml('Point Light', 2000)],
  ['Assets/Scenes/Main.unity', '3', '%YAML 1.1\n--- !u!29 &1\nSceneSettings:\n  m_Name: Main\n'],
  ['Assets/Scripts/PlayerController.cs', '4', 'public class PlayerController : MonoBehaviour { }\n'],
  ['Assets/Textures/player_skin.png', '6', 'not really a png'],
  ['Assets/UI/Button.prefab', '8', prefabYaml('Button', 3000)],
  ['Assets/UI/Icons/close.png', '9', 'not really a png'],
  ['Assets/UIX/Thing.prefab', 'a', prefabYaml('Thing', 4000)],
]

/** Write the fixture project, `.meta` sidecars included. */
function makeProject() {
  const root = mkdtempSync(join(tmpdir(), 'asset-query-'))
  for (const [path, digit, body] of FILES) {
    const absolute = join(root, ...path.split('/'))
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, body)
    writeFileSync(`${absolute}.meta`, `fileFormatVersion: 2\nguid: ${guid(digit)}\n`)
  }
  return root
}

/** Run one body against a fresh project; the scan cache is per project root. */
async function withProject(run) {
  const root = makeProject()
  try {
    __resetAssetDbForTest()
    return await run(root)
  } finally {
    __resetAssetDbForTest()
    removeProject(root)
  }
}

/**
 * Best-effort cleanup.
 *
 * `scanAssets` hands the index it just refreshed to the process and keeps its
 * SQLite handle open (`src/asset-db.js`), and Windows refuses to delete a folder
 * that holds one — `test/asset-db.test.js` hits the same EPERM. Cleanup failing
 * says nothing about the query under test, so it must not turn a green
 * assertion into a red test.
 */
function removeProject(root) {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  } catch {
    // A temp directory left behind is the documented cost of the shared index.
  }
}

// ─── parser ─────────────────────────────────────────────────────────────────

test('space-separated predicates are ANDed and keep their order', () => {
  const predicates = parseAssetQuery('t:prefab under:Assets/UI n:butt')
  assert.deepEqual(predicates.map((predicate) => predicate.kind), ['type', 'under', 'nameContains'])
  assert.deepEqual(predicates[0].terms, ['prefab'])
  // `under:` stores the normalised prefix it compares against.
  assert.equal(predicates[1].prefix, 'assets/ui/')
  assert.deepEqual(predicates[2].values, ['butt'])
})

test('| inside a value is OR, and the value list keeps both alternatives', () => {
  const [types, names] = parseAssetQuery('t:prefab|script n:player|hero')
  assert.deepEqual(types.terms, ['prefab', 'script'])
  assert.deepEqual(names.values, ['player', 'hero'])
})

test('a quoted value keeps its spaces; n= is exact, n^ prefix, n$ suffix, n: substring', () => {
  assert.deepEqual(parseAssetQuery('n:"Point Light"')[0], { kind: 'nameContains', values: ['Point Light'] })
  assert.deepEqual(parseAssetQuery('n="Point Light"')[0], { kind: 'nameExact', values: ['Point Light'] })
  assert.deepEqual(parseAssetQuery('n^Pla')[0], { kind: 'namePrefix', values: ['Pla'] })
  assert.deepEqual(parseAssetQuery('n$r')[0], { kind: 'nameSuffix', values: ['r'] })
})

test('backslash escapes a quote, a pipe and a space', () => {
  // `n:"a \"b\""` — the quotes are grouped and the inner pair is escaped.
  assert.deepEqual(parseAssetQuery('n:"a \\"b\\""')[0].values, ['a "b"'])
  // `\|` is a literal pipe inside one value, not an OR.
  assert.deepEqual(parseAssetQuery('n:a\\|b')[0].values, ['a|b'])
  // `\ ` keeps two words in one token.
  assert.deepEqual(parseAssetQuery('n^a\\ b')[0].values, ['a b'])
  // Only quote/backslash/pipe/whitespace are escapable; the rest keeps its
  // backslash, as upstream's `is_query_escape_char` decides.
  assert.deepEqual(parseAssetQuery('n^a\\b')[0].values, ['a\\b'])
})

test('predicate names are case-insensitive and type values follow upstream aliases', () => {
  assert.deepEqual(parseAssetQuery('T:PREFAB')[0].terms, ['prefab'])
  assert.deepEqual(parseAssetQuery('t:mat')[0].terms, ['material'])
  assert.deepEqual(parseAssetQuery('t:GenericAsset')[0].terms, ['genericasset', 'scriptableobject'])
  assert.deepEqual(parseAssetQuery('t:Controller')[0].terms, ['animatorcontroller'])
  assert.deepEqual(parseAssetQuery('t:anim')[0].terms, ['animation', 'animationclip'])
  assert.deepEqual(parseAssetQuery('t:mesh')[0].terms, ['mesh', 'model'])
  // A word with no alias is used verbatim — that is how a file extension
  // reaches a type, because upstream indexes the extension as a type term.
  assert.deepEqual(parseAssetQuery('t:png')[0].terms, ['png'])
})

test('under: normalises separators and trailing slashes like the plugin under filter', () => {
  assert.equal(parseAssetQuery('under:Assets/UI')[0].prefix, 'assets/ui/')
  assert.equal(parseAssetQuery('under:Assets/UI/')[0].prefix, 'assets/ui/')
  assert.equal(parseAssetQuery('under:Assets\\UI')[0].prefix, 'assets/ui/')
  // An empty prefix matches nothing, exactly like upstream's `"/"` bound.
  assert.equal(parseAssetQuery('under:')[0].prefix, '/')
})

test('guid: is 32 hex, case-insensitive in value, and rejects anything else', () => {
  assert.equal(parseAssetQuery(`guid:${guid('a').toUpperCase()}`)[0].guid, guid('a'))
  assert.throws(() => parseAssetQuery('guid:not-a-guid'), /Invalid GUID: 'not-a-guid' \(expected 32 hex chars\)/)
  assert.throws(() => parseAssetQuery(`guid:${'1'.repeat(31)}`), /Invalid GUID/)
  // Dashed/braced forms are rejected, as upstream's `parse_guid_hex` requires.
  assert.throws(() => parseAssetQuery('guid:11111111-1111-1111-1111-111111111111'), /Invalid GUID/)
})

test('fileID: is parsed case-insensitively and must be an integer', () => {
  assert.deepEqual(parseAssetQuery('fileID:1000')[0], { kind: 'fileId', fileId: 1000 })
  assert.deepEqual(parseAssetQuery('fileid:-7')[0], { kind: 'fileId', fileId: -7 })
  assert.throws(() => parseAssetQuery('fileID:abc'), /Invalid fileID: 'abc' \(expected integer\)/)
})

test('a bad query fails with the upstream message rather than an empty result', () => {
  assert.throws(() => parseAssetQuery('zzz:1'), /Unknown predicate: 'zzz:1'/)
  assert.throws(() => parseAssetQuery('prefab'), /Unknown predicate: 'prefab'/)
  assert.throws(() => parseAssetQuery(''), /Empty query. Provide at least one predicate/)
  assert.throws(() => parseAssetQuery('   '), /Empty query/)
  assert.throws(() => parseAssetQuery('t:'), /Empty type predicate after t:/)
  assert.throws(() => parseAssetQuery('n:"Point Light'), /Unclosed quote in query/)
  assert.throws(() => parseAssetQuery(undefined), /q is required/)
  assert.throws(() => parseAssetQuery(42), /q is required/)
})

test('range parses to a 1-indexed page clamped at 200 rows', () => {
  assert.deepEqual(parseAssetRange(), { countOnly: false, start: 1, end: 20, offset: 0, limit: 20 })
  assert.deepEqual(parseAssetRange('21-40'), { countOnly: false, start: 21, end: 40, offset: 20, limit: 20 })
  assert.deepEqual(parseAssetRange('0'), { countOnly: true, start: 0, end: 0, offset: 0, limit: 0 })
  assert.equal(parseAssetRange('1-500').limit, MAX_QUERY_ROWS)
  assert.equal(parseAssetRange('0-5').start, 1)
  assert.equal(parseAssetRange('nonsense-30').start, 1)
  assert.throws(() => parseAssetRange('3-1'), /Invalid range '3-1': end must be >= start/)
  assert.throws(() => parseAssetRange('1..20'), /Invalid range '1\.\.20'/)
  assert.throws(() => parseAssetRange(20), /range must be a string/)
})

test('fields default to the path column and render in the upstream order', () => {
  assert.deepEqual(normalizeQueryFields(), ['p'])
  assert.deepEqual(normalizeQueryFields([]), ['p'])
  assert.deepEqual(normalizeQueryFields(['n', 'p']), ['n', 'p'])
  // Order is fixed by the renderer, not by the request.
  assert.deepEqual(normalizeQueryFields(['guid', 'tp']), ['tp', 'guid'])
  // Long spellings are conveniences for the short enum.
  assert.deepEqual(normalizeQueryFields(['path', 'name', 'type']), ['tp', 'n', 'p'])
  assert.throws(() => normalizeQueryFields(['nope']), /Unknown field 'nope'/)
  assert.throws(() => normalizeQueryFields('p'), /fields must be an array/)
})

// ─── query against a real index ─────────────────────────────────────────────

test('a type predicate lists matching paths with the upstream header', async () => {
  await withProject(async (root) => {
    const result = await searchAssetsByQuery(root, { q: 't:prefab' })
    assert.equal(result.total, 4)
    assert.equal(result.start, 1)
    assert.equal(result.end, 4)
    assert.deepEqual(
      result.rows.map((row) => row.path),
      [
        'Assets/Prefabs/Player.prefab',
        'Assets/Prefabs/Point Light.prefab',
        'Assets/UI/Button.prefab',
        'Assets/UIX/Thing.prefab',
      ],
    )
    // Default projection is the path column only — one tab-separated cell.
    assert.equal(
      result.text,
      [
        'total:4 showing:1-4',
        'Assets/Prefabs/Player.prefab',
        'Assets/Prefabs/Point Light.prefab',
        'Assets/UI/Button.prefab',
        'Assets/UIX/Thing.prefab',
      ].join('\n'),
    )
    // Rows always carry every column; `fields` only shapes the text.
    assert.deepEqual(result.rows[0], {
      path: 'Assets/Prefabs/Player.prefab',
      name: 'Player',
      type: 'prefab',
      tp: 'prefab',
      guid: guid('1'),
    })
    assert.equal(result.indexAvailable, true)
    assert.equal(result.unavailable, null)
  })
})

test('| alternatives widen a predicate, and predicates still AND together', async () => {
  await withProject(async (root) => {
    assert.equal((await searchAssetsByQuery(root, { q: 't:prefab|script' })).total, 5)
    assert.equal((await searchAssetsByQuery(root, { q: 't:prefab n:player' })).total, 1)
    assert.equal((await searchAssetsByQuery(root, { q: 't:prefab n:player|button' })).total, 2)
    assert.equal((await searchAssetsByQuery(root, { q: 'n:player|hero' })).total, 4)
  })
})

test('n= matches the file stem exactly, n^ a prefix, n$ a suffix, n: a substring', async () => {
  await withProject(async (root) => {
    // "Player" is the stem of both the prefab and the material.
    const exact = await searchAssetsByQuery(root, { q: 'n=player' })
    assert.deepEqual(exact.rows.map((row) => row.path), ['Assets/Materials/Player.mat', 'Assets/Prefabs/Player.prefab'])
    assert.equal((await searchAssetsByQuery(root, { q: 'n^Point' })).total, 1)
    assert.deepEqual((await searchAssetsByQuery(root, { q: 'n$skin' })).rows.map((row) => row.path), [
      'Assets/Textures/player_skin.png',
    ])
    // `n:` checks the stem and the whole file name, so an extension works too.
    assert.equal((await searchAssetsByQuery(root, { q: 'n:lay' })).total, 4)
    assert.equal((await searchAssetsByQuery(root, { q: 'n:png' })).total, 2)
  })
})

test('a quoted name with a space finds one asset', async () => {
  await withProject(async (root) => {
    const result = await searchAssetsByQuery(root, { q: 'n:"Point Light"', fields: ['n', 'p'] })
    assert.equal(result.total, 1)
    assert.equal(result.text, `total:1 showing:1-1\nPoint Light\tAssets/Prefabs/Point Light.prefab`)
  })
})

test('under: is a directory prefix, not a string prefix', async () => {
  await withProject(async (root) => {
    // `Assets/UIX/Thing.prefab` must not match `under:Assets/UI`, while the
    // nested `Assets/UI/Icons/close.png` must.
    const under = await searchAssetsByQuery(root, { q: 'under:Assets/UI' })
    assert.deepEqual(under.rows.map((row) => row.path), ['Assets/UI/Button.prefab', 'Assets/UI/Icons/close.png'])
    assert.equal((await searchAssetsByQuery(root, { q: 't:prefab under:Assets/UI' })).total, 1)
    assert.equal((await searchAssetsByQuery(root, { q: 'under:Assets/UI/' })).total, 2)
    assert.equal((await searchAssetsByQuery(root, { q: 'under:Assets' })).total, FILES.length)
  })
})

test('guid: finds one asset and combines with a projection', async () => {
  await withProject(async (root) => {
    const result = await searchAssetsByQuery(root, { q: `guid:${guid('8')}`, fields: ['tp', 'n', 'p', 'guid'] })
    assert.equal(result.total, 1)
    assert.equal(result.text, `total:1 showing:1-1\nprefab\tButton\tAssets/UI/Button.prefab\t${guid('8')}`)
    assert.equal((await searchAssetsByQuery(root, { q: `guid:${guid('c')}` })).total, 0)
  })
})

test('the type vocabulary reaches assets through aliases and extensions', async () => {
  await withProject(async (root) => {
    assert.equal((await searchAssetsByQuery(root, { q: 't:mat' })).total, 1)
    assert.equal((await searchAssetsByQuery(root, { q: 't:texture' })).total, 2)
    assert.equal((await searchAssetsByQuery(root, { q: 't:png' })).total, 2)
    assert.equal((await searchAssetsByQuery(root, { q: 't:scene' })).total, 1)
    assert.equal((await searchAssetsByQuery(root, { q: 't:genericAsset' })).total, 1)
    assert.equal((await searchAssetsByQuery(root, { q: 't:audio|shader' })).total, 1)
    assert.equal((await searchAssetsByQuery(root, { q: 't:nope' })).total, 0)
  })
})

test('fileID: narrows to the assets holding that document', async () => {
  await withProject(async (root) => {
    const found = await searchAssetsByQuery(root, { q: 'fileID:1000 t:prefab' })
    assert.equal(found.total, 1)
    assert.equal(found.rows[0].path, 'Assets/Prefabs/Player.prefab')
    assert.equal((await searchAssetsByQuery(root, { q: 'fileID:424242' })).total, 0)
  })
})

test('range pages through the sorted result with the upstream header', async () => {
  await withProject(async (root) => {
    const second = await searchAssetsByQuery(root, { q: 't:prefab', range: '2-3' })
    assert.equal(second.total, 4)
    assert.equal(second.start, 2)
    assert.equal(second.end, 3)
    assert.deepEqual(second.rows.map((row) => row.path), ['Assets/Prefabs/Point Light.prefab', 'Assets/UI/Button.prefab'])
    assert.match(second.text, /^total:4 showing:2-3\n/)
    // A page past the end is upstream's `No Result`, not an empty header.
    const beyond = await searchAssetsByQuery(root, { q: 't:prefab', range: '9-10' })
    assert.equal(beyond.total, 4)
    assert.equal(beyond.text, 'No Result')
    assert.equal(beyond.start, 9)
    assert.equal(beyond.end, 8)
  })
})

test('range 0 answers the count only', async () => {
  await withProject(async (root) => {
    const counted = await searchAssetsByQuery(root, { q: 't:prefab', range: '0' })
    assert.equal(counted.text, 'total:4')
    assert.equal(counted.total, 4)
    assert.deepEqual(counted.rows, [])
    assert.equal(counted.range, '0')
  })
})

test('a query with no matches is "No Result" with total 0', async () => {
  await withProject(async (root) => {
    const none = await searchAssetsByQuery(root, { q: 'n:absent' })
    assert.equal(none.total, 0)
    assert.equal(none.text, 'No Result')
    assert.deepEqual(none.rows, [])
  })
})

test('the projection decides the columns and their order', async () => {
  await withProject(async (root) => {
    const result = await searchAssetsByQuery(root, { q: 'guid:' + guid('1'), fields: ['p', 'n'] })
    // Fixed render order (n before p) whatever order was requested.
    assert.equal(result.text, `total:1 showing:1-1\nPlayer\tAssets/Prefabs/Player.prefab`)
    assert.deepEqual(result.fields, ['n', 'p'])
    const types = await searchAssetsByQuery(root, { q: 't:prefab n=button', fields: ['tp'] })
    assert.equal(types.text, 'total:1 showing:1-1\nprefab')
  })
})

test('rescan rebuilds the index and still answers', async () => {
  await withProject(async (root) => {
    assert.equal((await searchAssetsByQuery(root, { q: 't:prefab' })).total, 4)
    const rescanned = await searchAssetsByQuery(root, { q: 't:prefab', rescan: true })
    assert.equal(rescanned.total, 4)
    assert.equal(rescanned.indexAvailable, true)
  })
})
