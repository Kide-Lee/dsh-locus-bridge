// Build the Windows-native dialog sidecar (`tools/unity-desktop-sidecar`).
//
// Same shape as scripts/build-compiler.mjs, and for the same reason: the output
// path is a contract with `src/unity-desktop-sidecar.js` (it looks for the
// assembly at exactly this path and builds it on first use), so the path is
// computed here once and `--check` lets CI prove the artifact matches the source.
//
// Usage: node scripts/build-desktop-sidecar.mjs [--check]
//   --check fails when the Release artifact is missing or older than any source
//   file, and writes nothing.
//
// Missing .NET: both modes report `no_dotnet` and exit 1 — the sidecar is an
// optional capability, but an explicit build request that cannot be honoured is
// something the user has to see. The SDK is never downloaded here; that is the
// contract shared with src/csharp/sidecar.js.

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROJECT_DIR = join(ROOT, 'tools', 'unity-desktop-sidecar')
const PROJECT_FILE = join(PROJECT_DIR, 'UnityDesktopSidecar.csproj')
const ASSEMBLY_NAME = 'UnityDesktopSidecar.dll'
const OUTPUT = join(PROJECT_DIR, 'bin', 'Release', 'net8.0', ASSEMBLY_NAME)

const checkOnly = process.argv.includes('--check')

/** Recursively collect .cs/.csproj files newer than the artifact, i.e. stale build input. */
function staleSources() {
  const stale = []
  const artifactMtime = statSync(OUTPUT).mtimeMs
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'bin' || entry.name === 'obj') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(cs|csproj)$/.test(entry.name)) continue
      if (statSync(full).mtimeMs > artifactMtime) stale.push(full)
    }
  }
  walk(PROJECT_DIR)
  return stale
}

/** Report a missing `dotnet` with the code the Node client uses for the same condition. */
function noDotnet(detail) {
  console.error(
    `desktop-sidecar: no_dotnet: ${detail}\n` +
      'The native dialog sidecar is optional: without it `unity_dialog` cannot be offered, ' +
      'and the plugin falls back to whatever the Unity payload can answer.\n' +
      'Install a .NET 8+ SDK/runtime, then run node scripts/build-desktop-sidecar.mjs again. ' +
      'This script never downloads an SDK.',
  )
  process.exit(1)
}

if (checkOnly) {
  if (!existsSync(OUTPUT)) {
    console.error(`desktop-sidecar: ${OUTPUT} is missing; run node scripts/build-desktop-sidecar.mjs`)
    process.exit(1)
  }
  const stale = staleSources()
  if (stale.length > 0) {
    console.error(`desktop-sidecar: ${OUTPUT} is older than ${stale.length} source file(s), e.g. ${stale[0]}`)
    process.exit(1)
  }
  console.log(`desktop-sidecar: ${OUTPUT} is up to date`)
  process.exit(0)
}

// A sandbox without a writable HOME makes `dotnet` fail on `~/.dotnet/*.sentinel`
// before it compiles anything, so both the CLI home and the package cache are
// pointed inside the workspace. The project has no PackageReference, so the
// build restores without network either way.
const buildEnv = {
  ...process.env,
  DOTNET_CLI_HOME: process.env.DOTNET_CLI_HOME ?? join(ROOT, '.tmp', 'dotnet-home'),
  NUGET_PACKAGES: process.env.NUGET_PACKAGES ?? join(ROOT, '.tmp', 'nuget'),
  DOTNET_CLI_TELEMETRY_OPTOUT: process.env.DOTNET_CLI_TELEMETRY_OPTOUT ?? '1',
  DOTNET_NOLOGO: process.env.DOTNET_NOLOGO ?? '1',
}

const result = spawnSync(
  'dotnet',
  ['build', PROJECT_FILE, '-c', 'Release', '--nologo', '-v', 'minimal'],
  { cwd: ROOT, stdio: 'inherit', env: buildEnv },
)

if (result.error) {
  noDotnet(
    `could not run "dotnet build" (${result.error.code ?? result.error.message}); ` +
      'no .NET 8+ SDK was found on PATH.',
  )
}

if (result.status !== 0) {
  console.error(`desktop-sidecar: dotnet build failed with exit code ${result.status}`)
  process.exit(result.status ?? 1)
}

if (!existsSync(OUTPUT)) {
  console.error(`desktop-sidecar: dotnet build reported success but ${OUTPUT} does not exist`)
  process.exit(1)
}

console.log(`desktop-sidecar: built ${OUTPUT}`)
