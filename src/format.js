// Human-readable renderings for Locus tool results.

import { CAPABILITIES, splitCapabilities } from './protocol.js'

/** Render a `status` result (or a failed connection attempt). */
export function formatStatus({
  connected,
  status,
  scenes = [],
  pipe,
  projectRoot,
  capabilities = [],
  reloadState = null,
  error,
  flavor = null,
  version = null,
  health = null,
  editorState = null,
}) {
  const lines = []
  if (connected) {
    lines.push(`Unity Editor: connected (${status})`)
  } else {
    lines.push('Unity Editor: disconnected')
  }
  if (projectRoot) lines.push(`Project: ${projectRoot}`)
  // The edition changes what the editor supports (Tuanjie tracks Unity 2022.3),
  // so it belongs next to the project line, not buried in a capabilities list.
  if (flavor) {
    const name = flavor === 'tuanjie' ? '团结引擎 (Tuanjie)' : 'Unity'
    lines.push(`Editor edition: ${name}${version ? ` ${version}` : ''}`)
  }
  if (pipe) lines.push(`Pipe: ${pipe}`)
  if (connected && scenes.length > 0) {
    lines.push(`Scenes: ${scenes.join(', ')}`)
    if (scenes.length > 1) lines.push(`Active scene: ${scenes[0]}`)
  }
  if (capabilities && capabilities.length > 0) {
    const caps = splitCapabilities(capabilities.join(','))
    // Highlight the capabilities this bridge relies on; the rest stay implied.
    const required = [CAPABILITIES.EXECUTION_PROGRESS_V1, CAPABILITIES.EXECUTION_CANCEL_V1, CAPABILITIES.COMPILE_RESULT_V1]
    const missing = required.filter((capability) => !caps.includes(capability))
    lines.push(
      `Capabilities: ${caps.join(', ')}` + (missing.length > 0 ? ` (missing: ${missing.join(', ')})` : ''),
    )
  }
  if (connected && reloadState && typeof reloadState === 'object') {
    const parts = []
    if (reloadState.converged_serial !== undefined) parts.push(`converged serial ${reloadState.converged_serial}`)
    if (reloadState.is_compiling) parts.push('compiling')
    if (reloadState.is_updating) parts.push('importing')
    if (reloadState.domain_generation) parts.push(`domain ${String(reloadState.domain_generation).slice(0, 8)}`)
    if (parts.length > 0) lines.push(`Reload state: ${parts.join(', ')}`)
  }
  // Health only speaks when it has evidence: a broker without the state probe
  // reports nothing rather than an empty "responsive" claim.
  if (health && health.diagnosis) lines.push(`Health: ${health.diagnosis}`)
  // The fused semantic state mirrors upstream `SemanticState`: which phase the
  // editor is in and whether Unity API calls are safe right now. `responsive`
  // above only answers "is the main thread alive".
  if (editorState) {
    const parts = [`phase ${editorState.phase}`]
    if (editorState.reloadPhase) parts.push(`reload ${editorState.reloadPhase}`)
    if (editorState.domain?.phase) parts.push(`domain ${editorState.domain.phase}`)
    if (editorState.mainThread?.state) parts.push(`main thread ${editorState.mainThread.state}`)
    if (editorState.safety?.recommendedAction) parts.push(`action ${editorState.safety.recommendedAction}`)
    parts.push(`${editorState.source}/${editorState.confidence}`)
    lines.push(`Editor state: ${parts.join('; ')}`)
  }
  if (error) lines.push(`Reason: ${error}`)
  // No generic "install the package" hint here: the caller appends the project's
  // actual diagnosis, which names the missing piece instead of listing all three.
  return lines.join('\n')
}
