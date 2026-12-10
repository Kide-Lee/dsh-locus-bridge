// Serialized usages of a C# script: where it is attached, and where one of its
// members is serialized or bound.
//
// Upstream (`Locus/src-tauri/src/tool/builtins/code_unity.rs`, `run_code_usages`)
// answers from its Rust `asset_db`: the assets that reference the script GUID are
// the candidates, each candidate file is read to list the component blocks whose
// `m_Script` points at the script, and (with `member`) the same files are scanned
// for a `member:` field value plus the indexed UnityEvent/AnimationEvent
// bindings. This module keeps that shape and that division of labour:
//
//   * which assets are candidates comes from the durable index
//     (`Library/Locus/asset-index.db`, the `refs` table this plugin's scan
//     writes), so the question is answered without re-walking the project;
//   * the per-document detail — the attach point, its line, the GameObject or
//     asset-object name, the serialized member values — comes from the YAML on
//     disk (`src/yaml-lite.js`), because the index stores object identities, not
//     line numbers or field values.
//
// It does not go through the broker: upstream's tool is an index query too, and
// answering it without the Editor is what lets it run with Unity closed. The one
// thing the Editor would add — a live, unsaved attachment — is why the answer
// says which index it came from.
//
// Not covered, and said so in every answer: `[SerializeReference]` instances of
// the file's types, plain `[Serializable]` values reached through another
// component's fields, prefab-instance property overrides, binary-serialized
// assets, Presets and custom serialization.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { scanAssets } from './asset-db.js'
import { projectRelative, readAssetGuid, resolveAssetPath } from './asset-graph.js'
import { indexStats, lookupIncomingEdges } from './asset-index-sync.js'
import { isUnityYamlPath, queryDocument, readYamlFile, walkFields } from './yaml-lite.js'

/** Upstream's default and ceiling for `max_results`. */
export const DEFAULT_MAX_RESULTS = 100
export const MAX_RESULTS_LIMIT = 400

/** Upstream reads at most this many referencing files in one answer. */
export const MAX_CANDIDATE_FILES = 500

/** Most candidates one index query may list; past it the answer is marked truncated. */
const CANDIDATE_LIMIT = 2000

/**
 * What this search does and does not see.
 *
 * Upstream prints a coverage note with every empty answer because "no usages"
 * is the answer a rename is judged by; the same reasoning applies here, and the
 * note also names the parts of upstream's index this plugin does not have.
 */
export const COVERAGE_NOTE =
  'Covered: m_Script attach points and serialized field values in text-serialized Assets/ and Packages/ assets, ' +
  'plus UnityEvent/AnimationEvent method-name bindings inside those assets. Not covered: [SerializeReference] ' +
  'instances of the declared types, plain [Serializable] values reached through other components, prefab-instance ' +
  'property overrides, binary-serialized assets, Presets, custom serialization (ISerializationCallbackReceiver, ' +
  'dictionaries), and string/reflection-based use. Code references are not covered here — use code_find_references.'

/**
 * Find where a .cs script is attached, and where one of its members is used.
 *
 * Returns `{ text }`: a report in upstream's layout, or a message starting with
 * `Error: ` when the question cannot be answered (no such script, no `.meta`,
 * nothing indexed). It never throws for those, because the caller acts on the
 * text either way.
 *
 * @param {string} projectRoot absolute Unity project root.
 * @param {{filePath?: string, member?: string, maxResults?: number}} args
 *   upstream's parameter names, camel-cased by this repo's convention.
 * @param {{incoming?: Function, scan?: Function}} [options]
 *   Lookup seam for tests; defaults to the durable index and `scanAssets`.
 * @returns {Promise<{text: string}>}
 */
export async function codeUsages(projectRoot, { filePath, member, maxResults } = {}, options = {}) {
  const request = normalizeRequest(projectRoot, { filePath, member, maxResults })
  if (request.error !== undefined) return failure(request.error)

  const { rel, guid, className, memberText, limit } = request
  const candidates = await candidatePaths(projectRoot, guid, {
    incoming: options.incoming ?? lookupIncomingEdges,
    scan: options.scan ?? scanAssets,
  })

  // One read per referencing asset, not per attach point: the file carries both
  // the component block and, in member mode, the field value and the bindings.
  const attachments = []
  const usages = []
  let filesRead = 0
  let truncatedFiles = false
  for (const path of candidates.paths) {
    if (filesRead >= MAX_CANDIDATE_FILES) {
      truncatedFiles = true
      break
    }
    let file
    try {
      file = readYamlFile(projectRoot, path)
    } catch {
      // A binary or unreadable candidate is skipped rather than reported as a
      // missing usage: the index saw a reference the text form cannot show.
      continue
    }
    filesRead += 1
    for (const document of file.documents) {
      if (!pointsAt(file, document, guid)) continue
      attachments.push({
        assetPath: file.path,
        line: document.lineStart,
        description: describeDocument(file, document),
      })
    }
    if (memberText !== null) usages.push(...memberUsagesIn(file, guid, memberText))
  }

  const body =
    memberText === null
      ? formatAttachments(attachments, { rel, className, guid, limit, truncatedFiles })
      : formatMemberUsages(usages, {
          className,
          member: memberText,
          candidates: candidates.paths.length,
          limit,
          truncatedFiles,
        })

  const source = provenance({ projectRoot, candidates, filesRead })
  return { text: `${body}\n\n${source}${binarySerializationNote(projectRoot, candidates)}` }
}

/**
 * `ProjectSettings.asset` records `serializationMode: 2` for Force Binary.
 *
 * In that mode scenes/prefabs are binary files, so the text-YAML analysis above
 * can legitimately return nothing while the project is full of references. An
 * empty answer that does not say this reads like "nothing uses it", which is
 * exactly the mistake this tool exists to prevent.
 */
function binarySerializationNote(projectRoot, candidates) {
  if (candidates.paths.length > 0) return ''
  try {
    const text = readFileSync(join(projectRoot, 'ProjectSettings', 'ProjectSettings.asset'), 'utf8')
    const match = /^\s*serializationMode:\s*(\d+)/m.exec(text)
    if (!match || Number(match[1]) !== 2) return ''
  } catch {
    return ''
  }
  return (
    '\n\n(This project has serializationMode: 2 (Force Binary): scenes and prefabs are binary-serialized, not text ' +
    'YAML. Switch Edit > Project Settings > Editor > Asset Serialization to Force Text, or inspect them through the ' +
    'live Unity Editor tools.)'
  )
}

// ─── request handling ───────────────────────────────────────────────────────

/**
 * Validate the arguments the way upstream does.
 *
 * @returns {{error: string}|{rel: string, guid: string, className: string,
 *   memberText: string|null, limit: number}}
 */
function normalizeRequest(projectRoot, { filePath, member, maxResults }) {
  const pathText = String(filePath ?? '').trim()
  if (pathText === '') {
    return {
      error: 'Missing required parameter: file_path (the .cs script, e.g. Assets/Scripts/PlayerController.cs).',
    }
  }
  let limit = DEFAULT_MAX_RESULTS
  if (maxResults !== undefined && maxResults !== null) {
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS_LIMIT) {
      return { error: `max_results must be an integer in 1..${MAX_RESULTS_LIMIT}; got ${JSON.stringify(maxResults)}.` }
    }
    limit = maxResults
  }
  let rel
  let guid
  let absolute
  try {
    absolute = resolveAssetPath(projectRoot, pathText)
    rel = projectRelative(projectRoot, pathText)
  } catch (error) {
    return { error: error.message }
  }
  // The file has to exist before its .meta is worth reading: "no such script"
  // and "script with no .meta" need different answers.
  if (!existsSync(absolute)) {
    return { error: `File not found: ${absolute}. file_path is resolved against the Unity project root ${projectRoot}.` }
  }
  if (!rel.toLowerCase().endsWith('.cs')) {
    return { error: `unity_code_usages expects a .cs script file (got '${rel}').` }
  }
  try {
    guid = readAssetGuid(projectRoot, pathText)
  } catch (error) {
    return { error: error.message }
  }
  const stem = rel.slice(rel.lastIndexOf('/') + 1).replace(/\.cs$/i, '')
  const memberText = typeof member === 'string' && member.trim() !== '' ? member.trim() : null
  return { rel, guid, className: stem, memberText, limit }
}

/**
 * The assets that may carry the script.
 *
 * The index answers this directly (one row per `m_Script` reference, written by
 * the same scan that fills `asset-index.db`). When the index cannot be opened —
 * no `node:sqlite`, or a project nobody has scanned yet — the in-memory scan
 * `src/asset-db.js` already keeps the same bindings, so the answer degrades to a
 * walk instead of an error.
 *
 * @returns {Promise<{paths: string[], mode: 'index'|'fallback', unavailable: string|null}>}
 */
async function candidatePaths(projectRoot, guid, deps) {
  const { incoming, scan } = deps
  let answer = incoming(projectRoot, [guid], { limit: CANDIDATE_LIMIT })
  let walked = null
  if (!answer.available) {
    walked = await scan(projectRoot)
    answer = incoming(projectRoot, [guid], { limit: CANDIDATE_LIMIT })
  }
  if (answer.available) {
    // Only text-serialized YAML assets can hold a component block; anything else
    // that points at the script is not an attach point.
    const paths = distinct(answer.edges.map((edge) => edge.sourcePath).filter((path) => isUnityYamlPath(path)))
    return { paths, mode: 'index', unavailable: null }
  }
  const index = walked ?? (await scan(projectRoot))
  const paths = distinct(
    index.memberBindings
      .filter((binding) => binding.scriptGuid === guid && binding.kind === 'script')
      .map((binding) => binding.assetPath),
  )
  return { paths, mode: 'fallback', unavailable: answer.unavailable }
}

function failure(message) {
  return { text: `Error: ${message}` }
}

// ─── reading one asset ──────────────────────────────────────────────────────

/** Whether one document's `m_Script` points at `guid`. */
function pointsAt(file, document, guid) {
  const script = queryDocument(document, '/m_Script/guid')
  return typeof script?.value === 'string' && script.value.toLowerCase() === guid
}

/**
 * How upstream names an attach point: a component on a GameObject, an asset
 * object (ScriptableObject) by its own name, or a component whose GameObject is
 * defined in a source prefab and therefore not in this file.
 */
function describeDocument(file, document) {
  const ownerId = ownerFileId(document)
  const ownerName = ownerId === null ? null : gameObjectName(file, ownerId)
  if (ownerName !== null) return `component on GameObject '${ownerName}'`
  const own = queryDocument(document, '/m_Name')
  if (typeof own?.value === 'string' && own.value !== '') return `asset object '${own.value}'`
  return 'component (GameObject defined in source prefab)'
}

/** The `fileID` a document's `m_GameObject` points at, or null. */
function ownerFileId(document) {
  const reference = queryDocument(document, '/m_GameObject/fileID')
  const value = typeof reference?.value === 'string' ? Number(reference.value) : NaN
  return Number.isSafeInteger(value) ? value : null
}

/** The `m_Name` of a GameObject document, or null. */
function gameObjectName(file, fileId) {
  const owner = file.documents.find((candidate) => candidate.fileId === fileId)
  if (owner === undefined) return null
  const name = queryDocument(owner, '/m_Name')
  return typeof name?.value === 'string' && name.value !== '' ? name.value : null
}

/** ` — GameObject 'Player'` for a document that belongs to one. */
function gameObjectSuffix(file, document) {
  const ownerId = ownerFileId(document)
  const ownerName = ownerId === null ? null : gameObjectName(file, ownerId)
  return ownerName === null ? '' : ` — GameObject '${ownerName}'`
}

/**
 * Serialized member usages inside one asset.
 *
 * A field value only counts inside this script's own component block: the same
 * field name on a different component says nothing about this script. A
 * UnityEvent/AnimationEvent name is matched file-wide instead, because the
 * component that raises the event is usually a different one in the same asset
 * (a Button calling this script's method), which is also why its target type
 * cannot be resolved from the text alone.
 */
function memberUsagesIn(file, guid, member) {
  const ours = new Set(file.documents.filter((document) => pointsAt(file, document, guid)).map((document) => document.fileId))
  const entries = []
  for (const document of file.documents) {
    const suffix = gameObjectSuffix(file, document)
    walkFields(document, (pointer, node) => {
      const key = node.key
      if (key === member && ours.has(document.fileId)) {
        entries.push({
          assetPath: file.path,
          line: node.line,
          description: `[serialized field] ${member}: ${preview(node)}${suffix}`,
        })
        return true
      }
      // `m_MethodName` is a UnityEvent persistent call, `functionName` an
      // AnimationEvent; both name the method by string, so both are hits.
      if ((key === 'm_MethodName' || key === 'functionName') && node.value === member) {
        const label = key === 'm_MethodName' ? 'UnityEvent' : 'AnimationEvent'
        const note = key === 'm_MethodName' ? 'target resolved at runtime' : 'receiver resolved at runtime'
        entries.push({
          assetPath: file.path,
          line: node.line,
          description: `[${label}] ${key}: ${member} (${note})${suffix}`,
        })
      }
      return true
    })
  }
  return entries
}

/** A field's value for the report: scalars as written, containers as a shape. */
function preview(node) {
  const value =
    node.kind === 'scalar'
      ? String(node.value ?? '')
      : node.kind === 'seq'
        ? `[${(node.children ?? []).length} item(s)]`
        : `{${(node.children ?? []).length} field(s)}`
  const trimmed = value.trim()
  return trimmed.length <= 60 ? trimmed : `${trimmed.slice(0, 60)}…`
}

// ─── rendering ──────────────────────────────────────────────────────────────

/** Attach-point report: `{total} attach point(s) of 'X'`. */
function formatAttachments(attachments, { rel, className, guid, limit, truncatedFiles }) {
  if (attachments.length === 0) {
    return (
      `No serialized usages of '${rel}': no indexed asset references script '${className}' ` +
      `(GUID ${guid}) as a component or ScriptableObject.\n\n${COVERAGE_NOTE}`
    )
  }
  const entries = [...attachments].sort(compareEntries)
  const lines = [`${entries.length} attach point${entries.length === 1 ? '' : 's'} of '${className}'`]
  pushGrouped(lines, entries.slice(0, limit))
  if (entries.length > limit) lines.push('', `(Showing the first ${limit} of ${entries.length}.)`)
  if (truncatedFiles) lines.push('', `(Only the first ${MAX_CANDIDATE_FILES} referencing assets were scanned.)`)
  return lines.join('\n')
}

/** Member report: `{total} serialized usage(s) of 'Class.member'`. */
function formatMemberUsages(usages, { className, member, candidates, limit, truncatedFiles }) {
  if (usages.length === 0) {
    return (
      `No serialized usages of '${className}.${member}' found in ${candidates} referencing asset(s) or their ` +
      `UnityEvent/AnimationEvent bindings.\n\n${COVERAGE_NOTE}`
    )
  }
  const entries = [...usages].sort(compareEntries)
  const lines = [`${entries.length} serialized usage${entries.length === 1 ? '' : 's'} of '${className}.${member}'`]
  pushGrouped(lines, entries.slice(0, limit))
  if (entries.length > limit) lines.push('', `(Showing the first ${limit} of ${entries.length}.)`)
  if (truncatedFiles) lines.push('', `(Only the first ${MAX_CANDIDATE_FILES} referencing assets were scanned.)`)
  return lines.join('\n')
}

/**
 * Upstream's layout: the asset path on its own line, then one indented
 * `{line}: {description}` per hit.
 */
function pushGrouped(lines, entries) {
  let current = ''
  for (const entry of entries) {
    if (entry.assetPath !== current) {
      if (current !== '') lines.push('')
      lines.push(entry.assetPath)
      current = entry.assetPath
    }
    lines.push(`  ${entry.line === null ? '?' : entry.line}: ${entry.description}`)
  }
}

/** Stable order: by path, then by the line the hit sits on. */
function compareEntries(left, right) {
  if (left.assetPath !== right.assetPath) return left.assetPath < right.assetPath ? -1 : 1
  return (left.line ?? 0) - (right.line ?? 0)
}

/** Which index answered, so "none" can be told apart from "stale" and "unreadable". */
function provenance({ projectRoot, candidates, filesRead }) {
  if (candidates.mode === 'index') {
    const stats = indexStats(projectRoot)
    const size = stats.available ? ` (${stats.files} file(s), ${stats.refs} reference(s))` : ''
    return (
      `source: asset index Library/Locus/asset-index.db${size}; ${filesRead} YAML file(s) parsed. ` +
      'Run unity_asset_search with rescan: true if these results look stale.'
    )
  }
  return (
    `source: project scan (the durable asset index is unavailable: ${candidates.unavailable ?? 'unknown'}); ` +
    `${filesRead} YAML file(s) parsed.`
  )
}

/** Distinct non-empty strings, in first-seen order. */
function distinct(values) {
  const seen = new Set()
  for (const value of values ?? []) {
    if (typeof value === 'string' && value !== '') seen.add(value)
  }
  return [...seen]
}

export { CANDIDATE_LIMIT }
