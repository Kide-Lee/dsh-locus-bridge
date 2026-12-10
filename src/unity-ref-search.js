// Project-wide asset reference search, aligned with upstream `unity_ref_search`.
//
// Upstream Locus answers this question from its Rust `asset_db` graph
// (`Locus/src-tauri/src/agent/instance/mod.rs`, `execute_unity_ref_search`):
// with `max_depth: 1` the answer is one block per asset on the far end of an
// edge, listing the serialized location of every reference inside it; a deeper
// walk returns the flat, sorted set of paths the traversal reached. This module
// reproduces that contract against this plugin's own index
// (`Library/Locus/asset-index.db`, written by `src/asset-db.js` while it scans),
// so "what references this material" is answered for the whole project and not
// only for the scenes Unity happens to have open.
//
// Two deliberate differences from upstream:
//
//   * Upstream's Rust also accepts an undocumented `fileID` argument scoping the
//     query to one document. It is not implemented here: this index records the
//     *referenced object's* local id in `to_file_id` (an object reference stores
//     the referenced document's id, `m_Script` stores the MonoScript id
//     11500000), which is not the identity upstream's `get_direct_refs_for_object`
//     scopes by, so accepting the argument would silently answer a different
//     question.
//
//   * When `node:sqlite` is unavailable the walk falls back to deriving the edges
//     from the YAML on disk with `deriveRows` — the same derivation the index
//     writes, run without the SQLite round-trip — so the tool still answers on
//     Node builds where the index cannot be opened at all. That path re-parses
//     files and says so in its source line.

import { existsSync } from 'node:fs'

import { scanAssets } from './asset-db.js'
import { projectRelative, readAssetGuid, resolveAssetPath } from './asset-graph.js'
import { deriveRows, indexStats, lookupIncomingEdges, lookupOutgoingEdges } from './asset-index-sync.js'
import { isUnityYamlPath, readYamlFile } from './yaml-lite.js'

/** Upstream caps `max_depth` at 10; a deeper walk stops being useful well before that. */
export const MAX_DEPTH_LIMIT = 10

/** `direction` values, in the order upstream documents them. */
export const DIRECTIONS = Object.freeze(['references', 'dependencies'])

/** The `type_filter` names upstream accepts, in the index's own vocabulary. */
export const TYPE_FILTER_NAMES = Object.freeze([
  'scene',
  'prefab',
  'material',
  'animation',
  'controller',
  'genericAsset',
  'script',
  'texture',
  'audio',
  'shader',
  'model',
  'otherFile',
  'otherYaml',
  'metaOnly',
])

/**
 * `type_filter` spellings mapped to the asset type strings this plugin's index
 * stores (`src/asset-db.js` `TYPE_BY_EXT`, which already uses upstream's
 * `AssetKind::camel_str` values). The aliases mirror upstream's
 * `parse_asset_kind`, so a filter copied from Locus docs keeps working.
 */
const TYPE_ALIASES = Object.freeze({
  scene: 'scene',
  prefab: 'prefab',
  material: 'material',
  mat: 'material',
  animation: 'animation',
  anim: 'animation',
  controller: 'animatorController',
  animatorcontroller: 'animatorController',
  genericasset: 'genericAsset',
  scriptableobject: 'genericAsset',
  asset: 'genericAsset',
  otheryaml: 'otherYaml',
  metaonly: 'metaOnly',
  script: 'script',
  cs: 'script',
  texture: 'texture',
  tex: 'texture',
  image: 'texture',
  audio: 'audio',
  sound: 'audio',
  shader: 'shader',
  model: 'model',
  mesh: 'model',
  fbx: 'model',
  otherfile: 'otherFile',
  file: 'otherFile',
})

/** Most edges one index query may read; the report is grouped, not a per-edge log. */
const EDGE_LIMIT = 5000

/** Most files the fallback derivation parses; past it the answer is marked partial. */
const FALLBACK_FILE_LIMIT = 5000

/** Most paths a transitive answer lists before it summarises instead. */
const WALK_PATH_LIMIT = 1000

/**
 * Search the reference graph around one asset.
 *
 * Returns `{ text }`: a report in upstream's layout, or a message starting with
 * `Error: ` when the request cannot be answered. It never throws for a bad
 * argument or a missing index, because both are answers the caller can act on
 * (the tool reads the text out to the model either way).
 *
 * @param {string} projectRoot absolute Unity project root.
 * @param {{assetPath?: string, direction?: string, maxDepth?: number, typeFilter?: string}} args
 *   the upstream parameter names, camel-cased by this repo's convention.
 * @param {{incoming?: Function, outgoing?: Function}} [options]
 *   Lookup seam for tests; defaults to the durable index.
 * @returns {Promise<{text: string}>}
 */
export async function refSearch(projectRoot, { assetPath, direction, maxDepth, typeFilter } = {}, options = {}) {
  const request = normalizeRequest(projectRoot, { assetPath, direction, maxDepth, typeFilter })
  if (request.error !== undefined) return failure(request.error)

  const { rel, guid, depth, kinds, filterText } = request
  const lookups = {
    incoming: options.incoming ?? lookupIncomingEdges,
    outgoing: options.outgoing ?? lookupOutgoingEdges,
  }
  const lookup = direction === 'references' ? lookups.incoming : lookups.outgoing
  const origin = direction === 'references' ? guid : rel

  // A cold project has no index yet. One scan is what builds it, and it is the
  // same walk `unity_asset_search` runs, so this costs the caller nothing they
  // would not have paid anyway. Only when that still cannot answer (no
  // `node:sqlite`) does the disk derivation take over.
  let level = lookup(projectRoot, [origin], { limit: EDGE_LIMIT })
  let scan = null
  if (!level.available) {
    scan = await scanAssets(projectRoot)
    level = lookup(projectRoot, [origin], { limit: EDGE_LIMIT })
  }
  const unavailable = level.available ? null : level.unavailable
  const derived = level.available ? null : deriveProjectEdges(projectRoot, scan)

  /**
   * The edges leaving one walk level, whichever source is answering.
   *
   * Both modes are expressed the same way because the layout only needs edges;
   * the index answers a level with one query, the derived graph is filtered in
   * memory (it was paid for once).
   */
  const edgesAt = (keys) => {
    if (level.available) {
      const answer = lookup(projectRoot, keys, { limit: EDGE_LIMIT })
      return answer.available ? answer.edges : []
    }
    return direction === 'references'
      ? derived.edges.filter((edge) => keys.includes(edge.targetGuid))
      : derived.edges.filter((edge) => keys.includes(edge.sourcePath))
  }

  const body =
    depth > 1
      ? formatWalk(walkEdges({ origin, direction, depth, kinds, edgesAt }), { rel, direction, depth, kinds, filterText })
      : formatDirect(edgesAt([origin]), { rel, direction, kinds, filterText })

  const source = provenance({ projectRoot, indexed: level.available, unavailable, derived })
  return { text: `${body}\n\n${source}` }
}

/**
 * Compile `type_filter` into the index's type names.
 *
 * `undefined`/empty means "no filter" (upstream treats an all-empty filter the
 * same way); an unknown name is refused instead of dropped, because silently
 * ignoring it would answer a wider question than the caller asked.
 *
 * @param {unknown} typeFilter `|`-separated names, e.g. `script|prefab`.
 * @returns {Set<string>|null} the wanted types, or null for "everything".
 */
export function parseTypeFilter(typeFilter) {
  const text = typeof typeFilter === 'string' ? typeFilter.trim() : ''
  if (text === '') return null
  const kinds = new Set()
  for (const part of text.split('|')) {
    const name = part.trim()
    if (name === '') continue
    const kind = TYPE_ALIASES[name.toLowerCase()]
    if (kind === undefined) {
      throw new Error(
        `Unknown type '${name}' in type_filter. Valid types: ${TYPE_FILTER_NAMES.join(', ')} ` +
          '(aliases are also accepted: mat, anim, cs, tex, image, sound, mesh, fbx, file, asset).',
      )
    }
    kinds.add(kind)
  }
  return kinds.size === 0 ? null : kinds
}

// ─── request handling ───────────────────────────────────────────────────────

/**
 * Validate the arguments the way upstream does, so a caller that learned this
 * tool from Locus docs gets the same messages.
 *
 * @returns {{error: string}|{rel: string, guid: string, depth: number,
 *   kinds: Set<string>|null, filterText: string|null}}
 */
function normalizeRequest(projectRoot, { assetPath, direction, maxDepth, typeFilter }) {
  const assetText = String(assetPath ?? '').trim()
  if (assetText === '') {
    return {
      error:
        'Missing required parameter: asset_path (the asset path relative to the Unity project root, ' +
        "e.g. Assets/Prefabs/Player.prefab).",
    }
  }
  const directionText = String(direction ?? '').trim()
  if (directionText === '') {
    return { error: "Missing required parameter: direction (must be 'references' or 'dependencies')." }
  }
  if (!DIRECTIONS.includes(directionText)) {
    return { error: `Invalid direction '${directionText}'. Must be 'references' or 'dependencies'.` }
  }
  let depth = 1
  if (maxDepth !== undefined && maxDepth !== null) {
    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
      return {
        error: `max_depth must be a positive integer (1..${MAX_DEPTH_LIMIT}); got ${JSON.stringify(maxDepth)}.`,
      }
    }
    depth = Math.min(maxDepth, MAX_DEPTH_LIMIT)
  }
  let kinds
  try {
    kinds = parseTypeFilter(typeFilter)
  } catch (error) {
    return { error: error.message }
  }
  // The path stays project-relative in the report, which is how every other
  // asset tool names assets, and how the caller passed it in the first place.
  let rel
  let guid
  try {
    const absolute = resolveAssetPath(projectRoot, assetText)
    rel = projectRelative(projectRoot, assetText)
    if (!existsSync(absolute)) {
      return {
        error:
          `Asset not found: ${rel} inside ${projectRoot}. Pass a path relative to the Unity project ` +
          "root, e.g. 'Assets/Scenes/Main.unity'.",
      }
    }
    guid = readAssetGuid(projectRoot, assetText)
  } catch (error) {
    return { error: error.message }
  }
  const filterText = kinds === null ? null : [...kinds].sort().join('|')
  return { rel, guid, depth, kinds, filterText }
}

function failure(message) {
  return { text: `Error: ${message}` }
}

// ─── walking ────────────────────────────────────────────────────────────────

/**
 * Breadth-first walk out to `depth` levels.
 *
 * The type filter is applied to the result, not to the frontier: upstream's
 * `walk_refs` also traverses *through* assets the filter excludes, so a filter
 * narrows the answer without changing which assets are reachable.
 *
 * @returns {{paths: string[], truncated: boolean}}
 */
function walkEdges({ origin, direction, depth, kinds, edgesAt }) {
  const isRefs = direction === 'references'
  const visited = new Set([origin])
  const found = []
  let frontier = [origin]
  let truncated = false
  for (let level = 1; level <= depth; level += 1) {
    const next = []
    for (const edge of edgesAt(frontier)) {
      // An incoming edge continues from the *referencing* asset's GUID; an
      // outgoing edge continues from the asset it points at (or, when that GUID
      // resolves to no path, from the GUID itself, which is a leaf).
      const node = isRefs
        ? { key: edge.sourceGuid, path: edge.sourcePath, type: edge.sourceType }
        : {
            key: edge.targetPath ?? edge.targetGuid,
            path: edge.targetPath ?? edge.targetGuid,
            type: edge.targetType,
          }
      if (typeof node.key !== 'string' || node.key === '' || visited.has(node.key)) continue
      visited.add(node.key)
      if (found.length >= WALK_PATH_LIMIT) {
        truncated = true
        break
      }
      found.push(node)
      next.push(node.key)
    }
    if (truncated || next.length === 0) break
    frontier = next
  }
  const filtered = kinds === null ? found : found.filter((node) => kinds.has(node.type))
  return { paths: [...new Set(filtered.map((node) => node.path))].sort(), truncated }
}

// ─── rendering ──────────────────────────────────────────────────────────────

/** Label for one direction, spelled the way upstream's report does. */
function directionLabel(direction) {
  return direction === 'references' ? 'references to' : 'dependencies of'
}

/**
 * Depth-1 report: one block per asset on the far end, with every serialized
 * location the reference was found at (upstream's `ref_path` column).
 */
function formatDirect(edges, { rel, direction, kinds, filterText }) {
  const isRefs = direction === 'references'
  const groups = new Map()
  let filtered = 0
  for (const edge of edges) {
    const path = isRefs ? edge.sourcePath : (edge.targetPath ?? edge.targetGuid)
    const type = isRefs ? edge.sourceType : edge.targetType
    if (kinds !== null && !kinds.has(type)) {
      filtered += 1
      continue
    }
    const locations = groups.get(path) ?? []
    const location = formatLocation(edge)
    // One asset can store the same reference in several documents; upstream
    // de-duplicates per group for the same reason.
    if (!locations.includes(location)) locations.push(location)
    groups.set(path, locations)
  }
  if (edges.length === 0) return `No ${directionLabel(direction)} '${rel}'.`

  const paths = [...groups.keys()].sort()
  const filterSuffix = kinds === null ? '' : `, type: ${filterText}`
  const lines = [`${paths.length} ${directionLabel(direction)} '${rel}'${filterSuffix}:`]
  for (const path of paths) {
    lines.push('')
    lines.push(path)
    for (const location of groups.get(path)) lines.push(`  ${location}`)
  }
  if (filtered > 0) {
    lines.push('', `(${filtered} edge(s) did not match type_filter '${filterText}'.)`)
  }
  return lines.join('\n')
}

/** Depth-N report: the flat, sorted path list upstream prints for a walk. */
function formatWalk({ paths, truncated }, { rel, direction, depth, kinds, filterText }) {
  const filterSuffix = kinds === null ? '' : `, type: ${filterText}`
  if (paths.length === 0) {
    return `No ${directionLabel(direction)} '${rel}' (depth ${depth}${filterSuffix}).`
  }
  const lines = [`${paths.length} ${directionLabel(direction)} '${rel}' (depth ${depth}${filterSuffix}):`, '']
  for (const path of paths) lines.push(`  ${path}`)
  if (truncated) {
    lines.push('', `(Showing the first ${paths.length} reachable asset(s); narrow the search with type_filter.)`)
  }
  return lines.join('\n')
}

/**
 * Where inside the storing asset the reference sits: the document's type, its
 * name when the document has one, its file id, and the referenced local id.
 */
function formatLocation(edge) {
  const document =
    edge.fromTypeName === null
      ? `fileID ${edge.fromFileId}`
      : `${edge.fromTypeName}${edge.fromName === null ? '' : ` '${edge.fromName}'`} (fileID ${edge.fromFileId})`
  return edge.toFileId === null ? document : `${document} -> fileID ${edge.toFileId}`
}

/** Which data source answered, so a caller can tell "none" from "stale" and "unreadable". */
function provenance({ projectRoot, indexed, unavailable, derived }) {
  if (indexed) {
    const stats = indexStats(projectRoot)
    if (!stats.available) return `source: asset index (${stats.unavailable ?? 'unavailable'}).`
    return (
      `source: asset index Library/Locus/asset-index.db (${stats.files} file(s), ${stats.refs} reference(s)); ` +
      'run unity_asset_search with rescan: true if these results look stale.'
    )
  }
  const parsed = derived?.filesParsed ?? 0
  return (
    `source: YAML on disk (${parsed} file(s) parsed${derived?.partial ? ', partial' : ''}; the durable asset ` +
    `index is unavailable: ${unavailable ?? 'unknown'}).`
  )
}

// ─── disk fallback ──────────────────────────────────────────────────────────

/**
 * The whole project's edges, derived from the YAML on disk.
 *
 * This is the path taken when the index cannot be opened at all (`node:sqlite`
 * missing, or a Node build without it). It runs the same derivation the index
 * writes (`deriveRows`), so both modes answer from identical rules; only the
 * delivery differs. The GUID → path map comes from the in-memory scan, which is
 * already built by the time this runs.
 *
 * @returns {{edges: Array<object>, filesParsed: number, partial: boolean}}
 */
function deriveProjectEdges(projectRoot, scan) {
  const assets = scan?.assets ?? []
  const byGuid = new Map()
  for (const asset of assets) {
    if (typeof asset.guid === 'string' && asset.guid !== '') byGuid.set(asset.guid, asset)
  }
  const edges = []
  let filesParsed = 0
  let partial = false
  for (const asset of assets) {
    if (!isUnityYamlPath(asset.path)) continue
    if (filesParsed >= FALLBACK_FILE_LIMIT) {
      partial = true
      break
    }
    let rows
    try {
      rows = deriveRows({ ...asset, root: projectRoot, yaml: true }, readYamlFile)
    } catch {
      // A binary or unreadable asset is not an edge source; the scan already
      // counted it, so this is not a partial answer.
      continue
    }
    filesParsed += 1
    const documents = new Map((rows.objects ?? []).map((object) => [object.fileId, object]))
    for (const ref of rows.refs ?? []) {
      const document = documents.get(ref.fromFileId)
      const target = byGuid.get(ref.toGuid)
      edges.push({
        sourcePath: asset.path,
        sourceGuid: asset.guid ?? null,
        sourceType: asset.type ?? null,
        fromFileId: ref.fromFileId,
        fromTypeName: document?.typeName ?? null,
        fromName: document?.name ?? null,
        targetGuid: ref.toGuid,
        targetPath: target?.path ?? null,
        targetType: target?.type ?? null,
        toFileId: ref.toFileId ?? null,
      })
    }
  }
  return { edges, filesParsed, partial }
}

export { EDGE_LIMIT, FALLBACK_FILE_LIMIT, WALK_PATH_LIMIT }
