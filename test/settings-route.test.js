// The settings route, and the preview plane refusing while it is off.
//
// The route is the only way the settings page reaches the Host, and the only
// place the switch becomes a change in the running process, so both halves are
// exercised over real HTTP against a throwaway bridge home.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { registerAssetRoutes, ROUTE_PREFIX } from '../src/sidebar/routes.js'
import { HOME_ENV, readSettings, saveSettings, settingsPath } from '../src/settings.js'

/**
 * One registered route table over a throwaway settings document.
 *
 * `connection: false` models a Host that owns route admission itself
 * (≥0.2.2-rc.2): it exposes no `requestRejection` and passes the admitted Peer
 * to the handler instead. The default models the older Host that still leases
 * the fence to the plugin.
 */
function fixture(t, { features = {}, preferences = {}, skills = {}, workspaces = [], connection = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'locus-settings-route-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { [HOME_ENV]: home }
  if (
    Object.keys(features).length > 0 ||
    Object.keys(preferences).length > 0 ||
    Object.keys(skills).length > 0
  ) {
    saveSettings({ features, preferences, skills }, env)
  }
  const handlers = []
  const applied = []
  const registry = {
    list: () => workspaces.map((workspace, index) => ({ id: `w${index}`, title: `W${index}`, ...workspace })),
  }
  registerAssetRoutes(
    {
      webServer: {
        register(route) {
          handlers.push(route)
          return () => {}
        },
      },
      effect: (fn) => fn(),
      // No Session, no editor: these tests only exercise the settings surface and
      // the guard that runs before any Unity call. The workspace registry is the
      // one service the settings page genuinely needs.
      get: (name) => {
        if (name === 'connection') {
          return connection ? { requestRejection: () => undefined } : undefined
        }
        if (name === 'workspaceRegistry') return registry
        return undefined
      },
    },
    {
      env,
      onFeaturesChanged: (effective) => applied.push(effective),
    },
  )
  return { env, home, handlers, applied }
}

async function serve(handlers, run, { peer } = {}) {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    const route = handlers.find((entry) => entry.path === path)
    if (!route) {
      res.writeHead(404)
      res.end()
      return
    }
    void route.handler(req, res, peer)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  try {
    return await run(`http://127.0.0.1:${server.address().port}${ROUTE_PREFIX}`)
  } finally {
    await new Promise((done) => server.close(done))
  }
}

test('GET reports the stored switches, the effective ones and the path', async (t) => {
  const { env, handlers } = fixture(t, { features: { csharp: false } })
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`)
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.equal(payload.ok, true)
    assert.equal(payload.features.csharp, false)
    assert.equal(payload.features.unity, true)
    assert.equal(payload.effective.csharp, false)
    assert.equal(payload.preferences.frameCache, true)
    assert.equal(payload.locked.csharp, false)
    assert.equal(payload.path, settingsPath(env))
  })
})

test('POST merges one switch, persists it and notifies the Host', async (t) => {
  const { env, handlers, applied } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ features: { unity: false } }),
    })
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.equal(payload.features.unity, false)
    assert.equal(payload.features.csharp, true, 'untouched planes survive the merge')
    assert.equal(readSettings(env).features.unity, false, 'the write reached the document')
    assert.equal(applied.length, 1, 'the Host re-registers on this callback')
    assert.equal(applied[0].unity, false)
  })
})

test('a patch that is not a boolean switch is refused, not silently ignored', async (t) => {
  const { env, handlers, applied } = fixture(t)
  await serve(handlers, async (base) => {
    for (const body of [
      { features: { unity: 'off' } },
      { features: { nonsense: true } },
      { preferences: { nonsense: true } },
      { unknown: true },
      { features: [] },
    ]) {
      const response = await fetch(`${base}/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 400, `${JSON.stringify(body)} must be a bad request`)
    }
    assert.equal(applied.length, 0, 'a refused write must not reach the Host')
    assert.equal(readSettings(env).features.unity, true, 'and must not touch the document')
  })
})

test('a method the route does not serve is a 405, not a read', async (t) => {
  const { handlers } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, { method: 'DELETE' })
    assert.equal(response.status, 405)
  })
})

test('the asset routes refuse with feature_disabled while the preview is off', async (t) => {
  const { handlers } = fixture(t, { features: { preview: false } })
  await serve(handlers, async (base) => {
    // Every Unity-backed route shares the guard; the two most reachable ones
    // stand for the group.
    for (const [path, method] of [
      [`/status?sessionId=s`, 'GET'],
      [`/asset?sessionId=s&path=Assets%2Fx.prefab`, 'GET'],
      [`/frame?sessionId=s&path=Assets%2Fx.prefab`, 'GET'],
    ]) {
      const response = await fetch(`${base}${path}`, { method })
      const payload = await response.json()
      assert.equal(response.status, 409, path)
      assert.equal(payload.error.code, 'feature_disabled', path)
    }
    // The settings surface itself stays reachable: it is how the switch comes
    // back on.
    const settings = await fetch(`${base}/settings`)
    assert.equal(settings.status, 200)
  })
})

test('the bundled model viewer is still served with the preview off', async (t) => {
  // It is a static asset, not a Unity read: refusing it would break the
  // settings page's own fetch path for no gain.
  const { handlers } = fixture(t, { features: { preview: false } })
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/model-viewer.js`, { method: 'GET' })
    assert.notEqual(response.status, 409)
  })
})

test('GET /workspaces lists the DSH workspaces and the stored selection', async (t) => {
  const workspace = join(tmpdir(), 'locus-ws-a')
  const { handlers } = fixture(t, {
    preferences: { workspacePath: workspace },
    workspaces: [{ path: workspace }],
  })
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/workspaces`)
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.deepEqual(payload.workspaces.map((entry) => entry.path), [workspace])
    assert.equal(payload.selected, workspace)
  })
})

test('POST /settings stores the workspace path as a string preference', async (t) => {
  const { env, handlers } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { workspacePath: 'E:/ws' } }),
    })
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.equal(payload.preferences.workspacePath, 'E:/ws')
    assert.equal(readSettings(env).preferences.workspacePath, 'E:/ws')
  })
})

test('a workspace path of the wrong type is refused like any other bad preference', async (t) => {
  const { handlers, applied } = fixture(t)
  await serve(handlers, async (base) => {
    for (const body of [{ preferences: { workspacePath: 42 } }, { preferences: { workspacePath: null } }]) {
      const response = await fetch(`${base}/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 400, JSON.stringify(body))
    }
    assert.equal(applied.length, 0, 'a refused write must not reach the Host')
  })
})

test('the projects scan follows the stored workspace and never a sibling', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'locus-ws-scan-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const workspace = join(parent, 'workspace')
  const sibling = join(parent, 'sibling')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(sibling, 'Assets'), { recursive: true })
  mkdirSync(join(sibling, 'ProjectSettings'), { recursive: true })

  const { handlers } = fixture(t, { preferences: { workspacePath: workspace } })
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/projects`)
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.deepEqual(payload.roots, [workspace], 'only the selected workspace is scanned')
    assert.deepEqual(payload.projects, [], 'the sibling project lies outside the workspace')
  })
})

test('GET /skills/state lists the package catalog and its switches', async (t) => {
  const { handlers } = fixture(t, { skills: { 'ui-toolkit': true } })
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/skills/state`)
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.equal(payload.packages.length, 5)
    // `executable` still means "the plugin can build code for this skill", so
    // only the two skills that ship C# sources qualify. `requiresUnity` (every
    // skill here) is a routing fact, not an executability one.
    assert.deepEqual(
      payload.packages.filter((entry) => entry.executable).map((entry) => entry.id),
      ['graphics-debugger', 'ui-toolkit'],
    )
    // The old boolean could not say that the graphics skill ships only half of
    // what it teaches, so capabilities are reported per name next to it.
    assert.deepEqual(payload.packages.find((entry) => entry.id === 'graphics-debugger').capabilities, {
      frameDebugger: true,
      renderDoc: false,
    })
    assert.deepEqual(payload.packages.find((entry) => entry.id === 'ui-toolkit').capabilities, { compile: true })
    assert.deepEqual(payload.packages.find((entry) => entry.id === 'view').capabilities, {}, 'nothing to compile, nothing declared missing')
    assert.equal(payload.packages.find((entry) => entry.id === 'ui-toolkit').enabled, true)
    assert.equal(payload.packages.find((entry) => entry.id === 'debugger').enabled, false)
    // No workspace, no compile target, no per-skill state: the only thing this
    // route reports is the catalog and which rows are on.
    assert.equal('projectRoot' in payload, false)
    assert.equal('states' in payload, false)
    assert.equal('skillsDir' in payload, false)
  })
})
test('POST /settings stores one skill switch and leaves the rest alone', async (t) => {
  const { env, handlers } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skills: { profiler: true } }),
    })
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.equal(payload.skills.profiler, true)
    assert.equal(payload.skills.debugger, false, 'a merge must not switch its siblings on')
    assert.equal(readSettings(env).skills.profiler, true)
    assert.equal(payload.features.unity, true, 'the feature planes are untouched')
  })
})

test('an unknown skill id is a bad request, not a silent no-op', async (t) => {
  const { handlers, applied } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skills: { 'no-such-skill': true } }),
    })
    assert.equal(response.status, 400)
    assert.equal(applied.length, 0, 'a refused write must not reach the Host')
  })
})

test('there is no master skills switch to send', async (t) => {
  const { handlers } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ features: { skills: true } }),
    })
    assert.equal(response.status, 400, 'the per-skill switches are the only control')
  })
})
test('POST /settings stores the Unity project choice as a string preference', async (t) => {
  const { env, handlers } = fixture(t)
  await serve(handlers, async (base) => {
    const response = await fetch(`${base}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { unityProject: 'E:/ws/Game' } }),
    })
    const payload = await response.json()
    assert.equal(response.status, 200)
    assert.equal(payload.preferences.unityProject, 'E:/ws/Game')
    assert.equal(readSettings(env).preferences.unityProject, 'E:/ws/Game')
  })
})

// A Host that admits routes itself (≥0.2.2-rc.2) no longer exposes
// `connection.requestRejection`; the admitted Peer is what proves the caller.
// Reading the missing method as "not rejected" would 403 every write on such a
// Host, and reading it as "rejected" would refuse the page's own writes, so the
// two halves are pinned here.

test('a route registered on an admitting Host keeps requiring admission', (t) => {
  const { handlers } = fixture(t, { connection: false })
  for (const route of handlers) {
    assert.equal(route.auth, 'required', `${route.path} states its admission rule`)
  }
})

test('the admitted Peer lets a write through on an admitting Host', async (t) => {
  const { env, handlers } = fixture(t, { connection: false })
  await serve(
    handlers,
    async (base) => {
      const response = await fetch(`${base}/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: { unity: false } }),
      })
      assert.equal(response.status, 200)
      assert.equal(readSettings(env).features.unity, false)
    },
    { peer: { id: 'peer-1' } },
  )
})

test('no Peer and no fence is a refusal, not a silent allow', async (t) => {
  const { env, handlers } = fixture(t, { connection: false })
  await serve(handlers, async (base) => {
    for (const method of ['GET', 'POST']) {
      const response = await fetch(`${base}/settings`, {
        method,
        ...(method === 'POST'
          ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ features: { unity: false } }) }
          : {}),
      })
      assert.equal(response.status, 403, method)
    }
    assert.equal(readSettings(env).features.unity, true, 'a refused request never reaches the document')
  })
})
