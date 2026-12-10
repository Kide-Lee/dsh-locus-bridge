// Upstream `unity_asset_search` semantics (`q` / `range` / `fields`) over this
// plugin's SQLite asset index.
//
// Upstream Locus does not take `type`/`name`/`under`/`guid` arguments: it takes
// one predicate string, one row range and a projection, and answers
// `total:<N> showing:<a>-<b>` followed by tab-separated rows. The authoritative
// syntax is `Locus/tools/unity_asset_search.json`; the implementation is
// `Locus/src-tauri/src/asset_db/db.rs` (`parse_query` + `search_assets`) and the
// output shaping in `Locus/src-tauri/src/agent/instance/mod.rs`
// (`execute_unity_asset_search`).
//
// This module is the JS port of that surface, deliberately kept separate from
// `src/tools.js` so the argument wiring stays one small change there. The rows
// come from the durable index (`Library/Locus/asset-index.db`, `src/asset-db.js`
// scans it and `src/asset-index.js` owns the schema), never from a second walk.
//
// Where the two models differ, the difference is at the *row* level, not the
// predicate level: upstream indexes one row per serialized object, this index
// has one row per asset file. So `t:material` here means "a file whose asset
// type is material", not "a material object inside any file"; `n`/`n=`/`n^`/
// `n$`/`n:`/`under:`/`guid:` are evaluated per file (upstream evaluates them per
// object, and a file's main object is described by exactly the same derived
// columns: `name_lower` = file stem, `file_name_lower` = file name, `path_lower`
// = path). Every such difference is spelled out at the point it happens.

import { scanAssets } from './asset-db.js'
import { closeIndex, openIndex, selectAssets } from './asset-index.js'

/** Maximum rows one page may return, exactly as upstream clamps it. */
export const MAX_QUERY_ROWS = 200

/** The range the DSL defaults to when `range` is omitted. */
export const DEFAULT_QUERY_RANGE = '1-20'

/** The type vocabulary the tool description advertises, in its own order. */
export const QUERY_TYPES = Object.freeze([
  'scene',
  'prefab',
  'material',
  'animation',
  'animatorController',
  'genericAsset',
  'script',
  'texture',
  'audio',
  'shader',
  'model',
  'otherYaml',
  'metaOnly',
])

/** The field names a projection may use, in the order upstream renders them. */
export const QUERY_FIELDS = Object.freeze(['tp', 'n', 'p', 'guid'])

/** Rendered column order: fixed, whatever order `fields` listed (upstream does the same). */
const FIELD_ORDER = ['tp', 'n', 'p', 'guid', 'fileID']

/**
 * Accepted `fields` spellings.
 *
 * `tp`/`n`/`p`/`guid` are the documented enum; `fileID` is the extra column
 * upstream's Rust code also understands (`file_id` there), which is empty for a
 * file-level row because such a row has no document file id. The long names are
 * conveniences for callers that would rather pass `path` than `p`.
 */
const FIELD_ALIASES = Object.freeze({
  tp: 'tp',
  type: 'tp',
  n: 'n',
  name: 'n',
  p: 'p',
  path: 'p',
  guid: 'guid',
  fileid: 'fileID',
  file_id: 'fileID',
})

/**
 * A `t:` value expands to the type *words* it stands for, mirroring upstream's
 * `parse_asset_type_terms`. The words are then matched against the words the
 * stored asset type carries (`TYPE_WORDS`), which is how `t:mat` reaches a
 * material and `t:mesh` reaches a model.
 *
 * A word with no alias is used verbatim, which is how an extension reaches a
 * file type (`t:png`, `t:psd`) — upstream stores the extension as a type term
 * of every object (`object_type_terms`).
 */
const TYPE_ALIASES = Object.freeze({
  scene: ['scene', 'unity'],
  prefab: ['prefab'],
  genericasset: ['genericasset', 'scriptableobject'],
  scriptableobject: ['genericasset', 'scriptableobject'],
  asset: ['genericasset', 'scriptableobject'],
  material: ['material'],
  mat: ['material'],
  animation: ['animation', 'animationclip'],
  anim: ['animation', 'animationclip'],
  animationclip: ['animation', 'animationclip'],
  animatorcontroller: ['animatorcontroller'],
  controller: ['animatorcontroller'],
  otheryaml: ['otheryaml'],
  yaml: ['otheryaml'],
  metaonly: ['metaonly'],
  script: ['script'],
  cs: ['script'],
  csharp: ['script'],
  texture: ['texture'],
  tex: ['texture'],
  image: ['texture'],
  audio: ['audio'],
  sound: ['audio'],
  shader: ['shader'],
  model: ['model'],
  fbx: ['model'],
  mesh: ['mesh', 'model'],
  sprite: ['sprite', 'texture'],
  gameobject: ['gameobject'],
  game_object: ['gameobject'],
  component: ['component', 'monobehaviour'],
  monobehaviour: ['component', 'monobehaviour'],
})

/**
 * The type words one stored asset type carries — upstream's
 * `asset_kind_type_aliases`, keyed by this index's vocabulary. It includes the
 * camelCase name itself lowercased, so `t:genericAsset` and `t:asset` both land
 * on `genericAsset`.
 */
const TYPE_WORDS = Object.freeze({
  scene: ['scene', 'unity'],
  prefab: ['prefab'],
  genericAsset: ['genericasset', 'asset', 'scriptableobject'],
  material: ['material', 'mat'],
  animation: ['animation', 'anim', 'animationclip'],
  animatorController: ['animatorcontroller', 'controller'],
  otherYaml: ['otheryaml', 'yaml'],
  metaOnly: ['metaonly'],
  script: ['script', 'cs', 'csharp'],
  texture: ['texture', 'tex', 'image', 'sprite'],
  audio: ['audio', 'sound'],
  shader: ['shader'],
  model: ['model', 'fbx', 'mesh'],
  otherFile: ['otherfile', 'file'],
})

const UNCLOSED_QUOTE =
  'Unclosed quote in query. Use double quotes around values with spaces, e.g. n:"Point Light".'

const SUPPORTED_PREDICATES = 't:, n=, n^, n$, n:, under:, guid:, fileID:'

// ─── parsing ────────────────────────────────────────────────────────────────

/**
 * Parse one `q` string into predicates.
 *
 * Space-separated predicates are ANDed; `|` inside an unquoted predicate value
 * lists alternatives (OR); `"` groups a value that contains spaces; `\` escapes
 * `"`, `\`, `|` and whitespace. Predicate *names* are case-insensitive (the tool
 * description says so; upstream's Rust tokenizer only lowercases `fileID:`,
 * which is the one place its code and its documentation disagree — accepting
 * both spellings keeps a documented query working).
 *
 * @param {string} q - the query string.
 * @returns {Array<object>} predicates, in query order:
 *   `{kind: 'type', terms: string[]}`, `{kind: 'nameExact'|'namePrefix'|'nameSuffix'|'nameContains', values: string[]}`,
 *   `{kind: 'under', prefix: string}`, `{kind: 'guid', guid: string}`, `{kind: 'fileId', fileId: number}`.
 * @throws {Error} on an unclosed quote, an empty query, an unknown predicate or an invalid GUID/fileID.
 */
export function parseAssetQuery(q) {
  if (typeof q !== 'string') {
    throw new Error("q is required: a space-separated predicate query such as 't:prefab under:Assets/UI'.")
  }
  const predicates = []
  for (const token of splitQueryTokens(q)) {
    let rest = afterPrefix(token, 't:')
    if (rest !== null) {
      const terms = []
      const seen = new Set()
      for (const part of splitOrValues(rest)) {
        for (const term of parseAssetTypeTerms(part)) {
          if (seen.has(term)) continue
          seen.add(term)
          terms.push(term)
        }
      }
      if (terms.length === 0) throw new Error('Empty type predicate after t:')
      predicates.push({ kind: 'type', terms })
      continue
    }
    rest = afterPrefix(token, 'n=')
    if (rest !== null) {
      predicates.push({ kind: 'nameExact', values: splitOrValues(rest) })
      continue
    }
    rest = afterPrefix(token, 'n^')
    if (rest !== null) {
      predicates.push({ kind: 'namePrefix', values: splitOrValues(rest) })
      continue
    }
    rest = afterPrefix(token, 'n$')
    if (rest !== null) {
      predicates.push({ kind: 'nameSuffix', values: splitOrValues(rest) })
      continue
    }
    rest = afterPrefix(token, 'n:')
    if (rest !== null) {
      predicates.push({ kind: 'nameContains', values: splitOrValues(rest) })
      continue
    }
    rest = afterPrefix(token, 'under:')
    if (rest !== null) {
      predicates.push({ kind: 'under', prefix: normalizeUnderPrefix(unquoteQueryValue(rest)) })
      continue
    }
    rest = afterPrefix(token, 'guid:')
    if (rest !== null) {
      const raw = unquoteQueryValue(rest)
      if (!/^[0-9a-fA-F]{32}$/.test(raw)) {
        throw new Error(`Invalid GUID: '${raw}' (expected 32 hex chars)`)
      }
      predicates.push({ kind: 'guid', guid: raw.toLowerCase() })
      continue
    }
    // `fileID:` is case-insensitive upstream (`strip_prefix_ci`), and it is the
    // only predicate that needs object-level rows; see `searchAssetsByQuery`.
    rest = afterPrefix(token, 'fileid:')
    if (rest !== null) {
      const raw = unquoteQueryValue(rest)
      if (!/^-?\d+$/.test(raw)) throw new Error(`Invalid fileID: '${raw}' (expected integer)`)
      predicates.push({ kind: 'fileId', fileId: Number.parseInt(raw, 10) })
      continue
    }
    throw new Error(`Unknown predicate: '${token}'. Supported: ${SUPPORTED_PREDICATES}`)
  }
  if (predicates.length === 0) {
    throw new Error("Empty query. Provide at least one predicate (e.g. 't:prefab').")
  }
  return predicates
}

/**
 * Parse one `range` value.
 *
 * `'<start>-<end>'` is 1-indexed and inclusive (a missing or unparsable bound
 * falls back to 1 and 20, as upstream's `unwrap_or` does); the page is clamped
 * to `MAX_QUERY_ROWS`. `'0'` counts without fetching rows.
 *
 * @param {string} [range] - defaults to `'1-20'`.
 * @returns {{countOnly: boolean, start: number, end: number, offset: number, limit: number}}
 * @throws {Error} when the value has no `-` or ends before it starts.
 */
export function parseAssetRange(range) {
  const text = range === undefined || range === null ? DEFAULT_QUERY_RANGE : range
  if (typeof text !== 'string') {
    throw new Error(`range must be a string such as '1-20' or '0' (got ${JSON.stringify(text)}).`)
  }
  const trimmed = text.trim()
  if (trimmed === '0') return { countOnly: true, start: 0, end: 0, offset: 0, limit: 0 }
  const dash = trimmed.indexOf('-')
  if (dash < 0) {
    throw new Error(`Invalid range '${trimmed}'. Use '<start>-<end>' (e.g. '1-20') or '0' for count only.`)
  }
  const parsedStart = /^\d+$/.test(trimmed.slice(0, dash)) ? Number.parseInt(trimmed.slice(0, dash), 10) : Number.NaN
  const parsedEnd = /^\d+$/.test(trimmed.slice(dash + 1)) ? Number.parseInt(trimmed.slice(dash + 1), 10) : Number.NaN
  const start = Number.isFinite(parsedStart) ? Math.max(parsedStart, 1) : 1
  const end = Number.isFinite(parsedEnd) ? parsedEnd : 20
  if (end < start) throw new Error(`Invalid range '${trimmed}': end must be >= start`)
  return { countOnly: false, start, end, offset: start - 1, limit: Math.min(end - start + 1, MAX_QUERY_ROWS) }
}

/**
 * Resolve `fields` to the canonical column list, in render order.
 *
 * An omitted or empty projection is `['p']` — upstream's default is the path
 * column only (`want_all` adds `p` when `fields` is empty, and nothing else).
 *
 * @param {string[]|null|undefined} fields
 * @returns {string[]} canonical names from `FIELD_ORDER`.
 * @throws {Error} on a non-array value or an unknown field name.
 */
export function normalizeQueryFields(fields) {
  if (fields === undefined || fields === null) return ['p']
  if (!Array.isArray(fields)) throw new Error('fields must be an array of tp, n, p and/or guid.')
  const wanted = new Set()
  for (const entry of fields) {
    if (typeof entry !== 'string') throw new Error('fields must contain only strings (tp, n, p, guid).')
    const key = entry.trim().toLowerCase()
    if (key === '') continue
    const canonical = FIELD_ALIASES[key]
    if (canonical === undefined) {
      throw new Error(`Unknown field '${entry}'. Available fields: tp, n, p, guid.`)
    }
    wanted.add(canonical)
  }
  if (wanted.size === 0) return ['p']
  return FIELD_ORDER.filter((name) => wanted.has(name))
}

/** A double quote, backslash, pipe or whitespace — the characters `\` may escape. */
function isQueryEscapeChar(ch) {
  return ch === '"' || ch === '\\' || ch === '|' || /^\s$/u.test(ch)
}

function isWhitespace(ch) {
  return /^\s$/u.test(ch)
}

/**
 * Split a query into predicate tokens.
 *
 * Quotes and escapes are preserved in the token (the value splitter unquotes
 * them), because a quoted space must keep the token together while `n:"a b"`
 * still has to become the value `a b` later.
 */
function splitQueryTokens(q) {
  const tokens = []
  const chars = Array.from(q)
  let current = ''
  let quoted = false
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index]
    if (ch === '\\') {
      const next = chars[index + 1]
      if (next !== undefined && isQueryEscapeChar(next)) {
        current += ch + next
        index += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      current += ch
      continue
    }
    if (!quoted && isWhitespace(ch)) {
      if (current !== '') {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quoted) throw new Error(UNCLOSED_QUOTE)
  if (current !== '') tokens.push(current)
  return tokens
}

/** Split one predicate value on unquoted `|` (OR), unquoting each alternative. */
function splitOrValues(raw) {
  const values = []
  const chars = Array.from(raw)
  let current = ''
  let quoted = false
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index]
    if (ch === '\\') {
      const next = chars[index + 1]
      if (next !== undefined && isQueryEscapeChar(next)) {
        current += ch + next
        index += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      current += ch
      continue
    }
    if (ch === '|' && !quoted) {
      values.push(unquoteQueryValue(current))
      current = ''
      continue
    }
    current += ch
  }
  if (quoted) throw new Error(UNCLOSED_QUOTE)
  values.push(unquoteQueryValue(current))
  return values
}

/** Drop the quotes and resolve the escapes of one already-split value. */
function unquoteQueryValue(raw) {
  const chars = Array.from(raw)
  let out = ''
  let quoted = false
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index]
    if (ch === '\\') {
      const next = chars[index + 1]
      if (next !== undefined && isQueryEscapeChar(next)) {
        out += next
        index += 1
        continue
      }
      out += ch
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    out += ch
  }
  if (quoted) throw new Error(UNCLOSED_QUOTE)
  return out
}

/**
 * The tail of `token` when it starts with `prefix`, compared
 * case-insensitively; otherwise null. The value keeps its own case.
 */
function afterPrefix(token, prefix) {
  if (token.length < prefix.length) return null
  const head = token.slice(0, prefix.length)
  if (head.toLowerCase() !== prefix) return null
  return token.slice(prefix.length)
}

/** Upstream's `normalize_type_term`: trim punctuation off both ends, then lowercase. */
function normalizeTypeTerm(raw) {
  return raw
    .trim()
    .replace(/^[^A-Za-z0-9._]+/, '')
    .replace(/[^A-Za-z0-9._]+$/, '')
    .toLowerCase()
}

/** The type words one `t:` alternative stands for (empty for a blank value). */
function parseAssetTypeTerms(value) {
  const lower = normalizeTypeTerm(value)
  const aliases = TYPE_ALIASES[lower]
  if (aliases !== undefined) return [...aliases]
  return lower === '' ? [] : [lower]
}

/**
 * `under:` takes a path prefix. Upstream appends `/` and matches
 * `path_lower >= prefix AND path_lower < next_prefix(prefix)`, which is
 * `startsWith` over lowercased paths — so `under:Assets/UI` covers
 * `Assets/UI/…` but not `Assets/UIX/…` and not `Assets/UI.prefab`.
 *
 * Backslashes are folded to `/` because every path in this index uses `/`, so a
 * backslash can only be a caller typing a Windows path.
 */
function normalizeUnderPrefix(value) {
  const text = value.split('\\').join('/').replace(/\/+$/, '')
  return `${text.toLowerCase()}/`
}

// ─── matching ───────────────────────────────────────────────────────────────

/**
 * One asset row with the derived columns the predicates compare against,
 * computed once so a multi-predicate query does not re-lowercase the path per
 * predicate.
 */
function describeIndexRow(row) {
  const path = String(row.path ?? '')
  const slash = path.lastIndexOf('/')
  const fileName = slash < 0 ? path : path.slice(slash + 1)
  const dot = fileName.lastIndexOf('.')
  const name = dot < 0 ? fileName : fileName.slice(0, dot)
  const guid = typeof row.guid === 'string' && row.guid !== '' ? row.guid.toLowerCase() : null
  return {
    path,
    type: String(row.type ?? ''),
    // `name` is the readable stem (`n` as rendered); `nameLower`/`fileNameLower`
    // are upstream's `name_lower`/`file_name_lower` search columns.
    name,
    nameLower: name.toLowerCase(),
    fileNameLower: fileName.toLowerCase(),
    pathLower: path.toLowerCase(),
    typeTerms: typeTermsOf(row),
    guid,
  }
}

/** `TYPE_WORDS` keyed by lowercase type name, for a case-tolerant lookup. */
const TYPE_WORDS_BY_LOWER = new Map(Object.entries(TYPE_WORDS).map(([key, words]) => [key.toLowerCase(), words]))

/** Every type word one asset row carries: its kind aliases, its type and its extension. */
function typeTermsOf(row) {
  const terms = new Set()
  const type = String(row.type ?? '')
  const words = TYPE_WORDS[type] ?? TYPE_WORDS_BY_LOWER.get(type.toLowerCase())
  for (const word of words ?? []) terms.add(word)
  if (type !== '') terms.add(type.toLowerCase())
  const ext = String(row.ext ?? '').replace(/^\./, '').toLowerCase()
  if (ext !== '') terms.add(ext)
  return terms
}

/** Every predicate must hold (space = AND). */
function matchesAll(described, predicates, fileIdPaths) {
  for (const predicate of predicates) {
    if (!matchesPredicate(described, predicate, fileIdPaths)) return false
  }
  return true
}

/** One predicate holds for one row; `|` alternatives are ORed inside it. */
function matchesPredicate(described, predicate, fileIdPaths) {
  switch (predicate.kind) {
    case 'type':
      for (const term of predicate.terms) {
        if (described.typeTerms.has(term)) return true
      }
      return false
    case 'nameExact':
      return predicate.values.some((value) => value.toLowerCase() === described.nameLower)
    case 'namePrefix':
      return predicate.values.some((value) => described.nameLower.startsWith(value.toLowerCase()))
    case 'nameSuffix':
      return predicate.values.some((value) => described.nameLower.endsWith(value.toLowerCase()))
    case 'nameContains':
      // Upstream matches either the stem or the whole file name, so `n:png` and
      // `n:player_skin` both work. `%`/`_` are literal here: upstream spells this
      // as an unescaped SQL `LIKE`, where they would act as wildcards.
      return predicate.values.some((value) => {
        const lower = value.toLowerCase()
        return described.nameLower.includes(lower) || described.fileNameLower.includes(lower)
      })
    case 'under':
      return described.pathLower.startsWith(predicate.prefix)
    case 'guid':
      return described.guid !== null && described.guid === predicate.guid
    case 'fileId': {
      const paths = fileIdPaths.get(predicate.fileId)
      return paths !== undefined && paths.has(described.path)
    }
    default:
      throw new Error(`Unsupported predicate kind '${predicate.kind}'.`)
  }
}

/** Binary path order — the `ORDER BY path` upstream returns rows in. */
function comparePath(left, right) {
  if (left.path < right.path) return -1
  if (left.path > right.path) return 1
  return 0
}

// ─── the query ──────────────────────────────────────────────────────────────

/**
 * Run one upstream-shaped asset query against the project's asset index.
 *
 * The walk stays in `src/asset-db.js` (`scanAssets`, cached per process, which
 * also refreshes the durable index incrementally); the rows are read back from
 * `Library/Locus/asset-index.db` through a read-only connection — a second
 * read-write handle on a WAL database is what crashes the Editor. When the walk
 * was partial (or the durable update failed) the in-memory rows answer instead,
 * because the database would then describe an older tree.
 *
 * @param {string} projectRoot - absolute Unity project root.
 * @param {{q: string, range?: string, fields?: string[], rescan?: boolean}} options
 *   `q` is the predicate string, `range` a `'<start>-<end>'`/`'0'` page,
 *   `fields` the projection (`tp`, `n`, `p`, `guid`; default path only).
 * @returns {Promise<{text: string, total: number, start: number, end: number,
 *   rows: Array<{path: string, name: string, type: string, tp: string, guid: string|null}>,
 *   fields: string[], range: string, partial: boolean, indexAvailable: boolean,
 *   unavailable: string|null}>}
 *   `text` is the tool output: `total:<N> showing:<a>-<b>` then tab-separated
 *   rows (or `total:<N>` for `range: '0'`, or `No Result` when the page is
 *   empty). `rows` always carries every field; `fields` only shapes `text`.
 *   `start`/`end` echo the header; both are 0 for `range: '0'`, and `end` is
 *   `start - 1` when the requested page is empty (no `showing:` line exists).
 */
export async function searchAssetsByQuery(projectRoot, { q, range = DEFAULT_QUERY_RANGE, fields = null, rescan = false } = {}) {
  const predicates = parseAssetQuery(q)
  const paging = parseAssetRange(range)
  const projection = normalizeQueryFields(fields)
  const scanned = await scanAssets(projectRoot, { rescan })

  const opened = openSearchIndex(projectRoot, scanned)
  const indexAvailable = opened.db !== null
  const fileIdPaths = new Map()
  let rows
  try {
    rows = opened.db === null ? scanned.assets.map(toIndexRow) : selectAssets(opened.db, {})
    for (const predicate of predicates) {
      if (predicate.kind !== 'fileId') continue
      if (opened.db === null) {
        throw new Error(
          `fileID: needs the SQLite asset index (Library/Locus/asset-index.db), which is unavailable: ${opened.unavailable}`,
        )
      }
      fileIdPaths.set(predicate.fileId, pathsWithFileId(opened.db, predicate.fileId))
    }
  } finally {
    closeIndex(opened.db)
  }

  const matched = []
  for (const row of rows) {
    const described = describeIndexRow(row)
    if (!matchesAll(described, predicates, fileIdPaths)) continue
    matched.push(described)
  }
  // The database already ordered the rows; sorting again keeps the in-memory
  // fallback (which `scanAssets` ordered with a locale collation) identical.
  matched.sort(comparePath)

  const total = matched.length
  const page = paging.countOnly ? [] : matched.slice(paging.offset, paging.offset + paging.limit)
  const resultRows = page.map((described) => ({
    path: described.path,
    name: described.name,
    type: described.type,
    // `tp` is upstream's type column. A ScriptableObject asset prints
    // `ClassName(genericAsset)` there when the index knows the script class; this
    // index does not store script class names, so the plain type is rendered.
    tp: described.type,
    guid: described.guid,
  }))

  return {
    text: renderQueryText(total, paging, resultRows, projection),
    total,
    start: paging.countOnly ? 0 : paging.offset + 1,
    end: paging.countOnly ? 0 : paging.offset + resultRows.length,
    rows: resultRows,
    fields: projection,
    range: paging.countOnly ? '0' : `${paging.start}-${paging.end}`,
    partial: scanned.partial === true,
    indexAvailable,
    unavailable: opened.unavailable,
  }
}

/**
 * Open the durable index read-only when it can answer this call.
 *
 * `unavailable` is carried through so the result can say why the in-memory walk
 * answered instead of the database.
 */
function openSearchIndex(projectRoot, scanned) {
  if (scanned.partial === true) {
    return { db: null, unavailable: 'the asset scan was partial, so the in-memory walk answered this query' }
  }
  if (scanned.index !== null && scanned.index !== undefined && scanned.index.available === false) {
    return { db: null, unavailable: scanned.index.unavailable }
  }
  return openIndex(projectRoot, { create: false, readonly: true })
}

/** The walk entry reshaped to the columns `selectAssets` returns. */
function toIndexRow(asset) {
  return { guid: asset.guid, path: asset.path, ext: asset.ext, type: asset.type }
}

/** Asset paths holding a document with this file id (the `fileID:` predicate). */
function pathsWithFileId(db, fileId) {
  const paths = new Set()
  for (const row of db.prepare('SELECT DISTINCT path FROM objects WHERE file_id = ?').all(fileId)) {
    paths.add(row.path)
  }
  return paths
}

/** One row's cells in projection order, tab-joined by the caller. */
function cellsOf(row, fields) {
  const cells = []
  for (const field of fields) {
    if (field === 'tp') cells.push(row.tp)
    else if (field === 'n') cells.push(row.name)
    else if (field === 'p') cells.push(row.path)
    else if (field === 'guid') cells.push(row.guid ?? '')
    // `fileID` is a document id; a file-level row has none, and an empty cell
    // keeps the columns aligned.
    else cells.push('')
  }
  return cells
}

/**
 * The tool text, byte-for-byte in upstream's shape: a `total:<N> showing:<a>-<b>`
 * header line, then one tab-separated line per row. `range: '0'` answers only
 * the count, and an empty page answers `No Result` — including a page past the
 * end of a non-empty result, which is upstream's behaviour.
 */
function renderQueryText(total, paging, rows, fields) {
  if (paging.countOnly) return `total:${total}`
  if (rows.length === 0) return 'No Result'
  const header = `total:${total} showing:${paging.offset + 1}-${paging.offset + rows.length}`
  const lines = [header]
  for (const row of rows) lines.push(cellsOf(row, fields).join('\t'))
  return lines.join('\n')
}
