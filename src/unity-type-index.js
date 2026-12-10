// Unity 编译产物类型索引（对齐上游 `unity_type_index.rs`）。
//
// 上游的 type index 不是从源码里扫出来的，而是让 Unity 导出它**实际加载**的
// 程序集里的类型（`LocusBridge.TypeIndex.cs` 的 `ExportTypeIndexJson`），桌面端
// 只负责用指纹做增量判断、缓存和查询。这里照同样的分工做：
//
//   export_type_index_fingerprint → 指纹（所有程序集名 + 位置 + MVID + 写戳）
//   export_type_index             → { fingerprint, types: [{simpleName, ns, fullName, assembly}] }
//   缓存                          → Library/Locus/TypeIndex/unity-type-index-v2.json
//
// 指纹不变就不重导；变了才拉全量。缓存格式与上游同名同字段，两边可以互相复用。
//
// 这个索引补的是 Roslyn 工作区看不到的那一层：Unity 实际加载了哪些程序集、
// 同一个 simple name 在哪些 assembly 里各有一份。`code_*` 的符号消歧和
// `[SerializeReference]` 诊断需要这个归属。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getClient } from './client-pool.js'

/** 缓存 schema，与上游 `CACHE_VERSION` 一致。 */
export const TYPE_INDEX_VERSION = 2
/** 上游 `CACHE_REL_PATH`。 */
export const TYPE_INDEX_REL_PATH = join('Library', 'Locus', 'TypeIndex', 'unity-type-index-v2.json')

const FINGERPRINT_TIMEOUT_MS = 30_000
/** 导出要反射 Unity 加载的全部程序集，大项目首次可能到十几秒。 */
const EXPORT_TIMEOUT_MS = 180_000

/** 读缓存文件；不存在、版本不对或损坏都返回 null。 */
export function readTypeIndexCache(projectRoot) {
  const path = join(projectRoot, TYPE_INDEX_REL_PATH)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || parsed.version !== TYPE_INDEX_VERSION) return null
    if (!Array.isArray(parsed.types)) return null
    return {
      version: parsed.version,
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : '',
      exportedAtMs: Number(parsed.exportedAtMs) || 0,
      assemblies: parsed.assemblies && typeof parsed.assemblies === 'object' ? parsed.assemblies : {},
      types: parsed.types.filter(isTypeEntry),
    }
  } catch {
    return null
  }
}

function isTypeEntry(entry) {
  return (
    entry &&
    typeof entry === 'object' &&
    typeof entry.simpleName === 'string' &&
    typeof entry.fullName === 'string' &&
    typeof entry.assembly === 'string'
  )
}

function writeTypeIndexCache(projectRoot, { fingerprint, types }) {
  const path = join(projectRoot, TYPE_INDEX_REL_PATH)
  mkdirSync(dirname(path), { recursive: true })
  const body = JSON.stringify(
    {
      version: TYPE_INDEX_VERSION,
      fingerprint,
      exportedAtMs: Date.now(),
      // 上游在这里还记录 package_id/source_hash/active（来自 Packages 扫描）；
      // payload 导出没有这些信息，留空而不是编一个。
      assemblies: {},
      types,
    },
    null,
    0,
  )
  const tmp = `${path}.tmp`
  writeFileSync(tmp, body, 'utf8')
  renameSync(tmp, path)
  return { path, bytes: body.length }
}

/** 只问 Unity 要指纹；失败时返回 null（调用方决定是否继续用缓存）。 */
export async function fetchTypeIndexFingerprint(target) {
  const client = await getClient(target)
  const reply = await client.request('export_type_index_fingerprint', '', { timeoutMs: FINGERPRINT_TIMEOUT_MS })
  if (!reply?.ok) {
    throw new Error(`export_type_index_fingerprint failed: ${reply?.error ?? 'no answer'}`)
  }
  try {
    const parsed = JSON.parse(String(reply.message ?? '{}'))
    return typeof parsed.fingerprint === 'string' && parsed.fingerprint ? parsed.fingerprint : null
  } catch {
    return null
  }
}

/** 拉全量并解析成 `{ fingerprint, types }`。 */
export async function exportTypeIndex(target) {
  const client = await getClient(target)
  const reply = await client.request('export_type_index', '', { timeoutMs: EXPORT_TIMEOUT_MS })
  if (!reply?.ok) throw new Error(`export_type_index failed: ${reply?.error ?? 'no answer'}`)
  let parsed
  try {
    parsed = JSON.parse(String(reply.message ?? ''))
  } catch (error) {
    throw new Error(`export_type_index returned invalid JSON: ${error.message}`)
  }
  const types = Array.isArray(parsed?.types) ? parsed.types.filter(isTypeEntry) : []
  return {
    fingerprint: typeof parsed?.fingerprint === 'string' ? parsed.fingerprint : '',
    types,
  }
}

/**
 * 确保索引是最新的：指纹不变读缓存，变了重导并落盘。
 *
 * `force` 跳过指纹判断直接重导（诊断用）。返回 `{ index, refreshed, path }`；
 * 索引数据来自 Unity 时必须连得上编辑器——离线时调用方应先用
 * {@link readTypeIndexCache} 读旧缓存。
 */
export async function ensureTypeIndex(target, { force = false, onPhase = () => {} } = {}) {
  const projectRoot = target.projectRoot
  if (!projectRoot) throw new Error('type index requires a Unity project root')

  const cached = readTypeIndexCache(projectRoot)
  if (cached && !force) {
    onPhase('Checking the Unity type index fingerprint')
    let fingerprint = null
    try {
      fingerprint = await fetchTypeIndexFingerprint(target)
    } catch {
      // The editor is unreachable: the last exported index is still the best
      // description of what was loaded, so use it instead of failing.
      return { index: buildIndex(cached), refreshed: false, path: join(projectRoot, TYPE_INDEX_REL_PATH), stale: true }
    }
    if (fingerprint && fingerprint === cached.fingerprint) {
      return { index: buildIndex(cached), refreshed: false, path: join(projectRoot, TYPE_INDEX_REL_PATH), stale: false }
    }
  }

  onPhase('Exporting the Unity type index')
  const exported = await exportTypeIndex(target)
  const written = writeTypeIndexCache(projectRoot, exported)
  return {
    index: buildIndex({ ...exported, exportedAtMs: Date.now() }),
    refreshed: true,
    path: written.path,
    stale: false,
  }
}

/** 把缓存/导出数据编译成查询结构。 */
export function buildIndex({ fingerprint = '', types = [], exportedAtMs = 0 } = {}) {
  const bySimpleName = new Map()
  for (const entry of types) {
    const list = bySimpleName.get(entry.simpleName)
    if (list) list.push(entry)
    else bySimpleName.set(entry.simpleName, [entry])
  }
  return {
    fingerprint,
    exportedAtMs,
    types,
    bySimpleName,
    /**
     * Simple name → the assembly/full-name candidates Unity actually loaded.
     *
     * Ordered deterministically (assembly, then full name) so the same index
     * always answers the same way; `ambiguous` is still reported because a
     * caller must decide, not pick the first silently.
     */
    resolve(simpleName) {
      const candidates = (bySimpleName.get(simpleName) ?? [])
        .map((entry) => ({ fullName: entry.fullName, namespace: entry.ns, assembly: entry.assembly }))
        .sort((left, right) =>
          left.assembly === right.assembly
            ? left.fullName.localeCompare(right.fullName)
            : left.assembly.localeCompare(right.assembly),
        )
      return { simpleName, candidates, ambiguous: candidates.length > 1 }
    },
    /** All simple names, sorted (for diagnostics and search). */
    names() {
      return [...bySimpleName.keys()].sort()
    },
  }
}
