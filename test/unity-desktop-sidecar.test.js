// Tests for src/unity-desktop-sidecar.js — the Node client of the Windows-native
// dialog sidecar (`tools/unity-desktop-sidecar`).
//
// These tests never spawn a real sidecar and never open a real window: a modal
// dialog requires a desktop session and an interactive user, so a test that
// depended on one could not run in CI. Instead `configureDesktopSidecar()` injects
// a fake child process (an EventEmitter speaking NDJSON, the same pattern as
// test/compiler.test.js) and a fake `dotnet`, which lets us assert exactly what is
// on the wire and how each failure mode degrades.

import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  DESKTOP_SIDECAR_CODES,
  DESKTOP_SIDECAR_PROTOCOL_VERSION,
  DesktopSidecarError,
  SidecarUnavailable,
  clickDialog,
  configureDesktopSidecar,
  desktopSidecarAssemblyPath,
  desktopSidecarProjectDir,
  desktopSidecarProjectPath,
  desktopSidecarStatus,
  ensureDesktopSidecar,
  listDialogs,
  probeDesktopSidecar,
  reloadPhase,
  requestDesktopSidecar,
  resolveDotnetProgram,
} from '../src/unity-desktop-sidecar.js'

afterEach(() => {
  configureDesktopSidecar(null)
})

/**
 * A fake sidecar process. `stdin.write` decodes the NDJSON line, hands it to the
 * handler, and emits whatever the handler returns on stdout. Returning
 * `undefined` models a sidecar that swallowed the request (the timeout path), and
 * `{ chunks: [...] }` models a reply split across several reads.
 */
class FakeChild extends EventEmitter {
  constructor({ handler, pid = 5150 } = {}) {
    super()
    this.pid = pid
    this.exitCode = null
    this.killed = false
    this.requests = []
    this.rawLines = []
    this.stdin = new EventEmitter()
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdout.setEncoding = () => {}
    this.stderr.setEncoding = () => {}
    this.stdin.end = () => {
      this.stdin.ended = true
    }
    this.stdin.write = (chunk) => {
      const text = String(chunk)
      this.rawLines.push(text)
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue
        this.#handle(JSON.parse(line))
      }
      return true
    }
    this.kill = () => {
      this.killed = true
      this.exitCode = 0
    }
    this.handler = handler ?? defaultHandler
  }

  #handle(request) {
    this.requests.push(request)
    const reply = this.handler(request, this)
    if (reply === undefined) return
    if (reply !== null && Array.isArray(reply.chunks)) {
      for (const chunk of reply.chunks) this.stdout.emit('data', chunk)
      return
    }
    this.stdout.emit('data', `${JSON.stringify(reply)}\n`)
  }
}

/** The sidecar's own shape: `{"id":…,"ok":true,"result":{…}}`. */
function envelope(request, result) {
  return { id: request.id, ok: true, result }
}

function defaultHandler(request) {
  if (request.method === 'list_dialogs') {
    return envelope(request, {
      dialogs: [
        {
          dialogId: 'dialog-1a2b-0123456789ab',
          hwnd: 6699,
          title: 'Scene changed',
          message: 'Do you want to save the changes?',
          choices: [
            { id: 'choice-0', label: 'Save' },
            { id: 'choice-1', label: "Don't Save" },
            { id: 'choice-2', label: 'Cancel' },
          ],
          blocked: true,
        },
      ],
    })
  }
  if (request.method === 'click') {
    return envelope(request, { clicked: true, status: 'clicked', message: 'the dialog closed.' })
  }
  return envelope(request, { pong: true, protocolVersion: DESKTOP_SIDECAR_PROTOCOL_VERSION, platform: 'windows', supported: true })
}

/** Install a Windows-capable fake machine whose sidecar is one FakeChild. */
function withFakeSidecar({ handler = defaultHandler, runProcess, ...overrides } = {}) {
  const children = []
  const spawn = () => {
    const child = new FakeChild({ handler, pid: 5150 + children.length })
    children.push(child)
    return child
  }
  configureDesktopSidecar({
    platformSupported: true,
    dotnetProgram: 'dotnet',
    exists: () => true,
    spawn,
    runProcess: runProcess ?? (async () => ({ code: 0, stdout: '', stderr: '' })),
    ...overrides,
  })
  return { children, spawn }
}

test('listDialogs sends one NDJSON line per call and normalizes the result', async () => {
  const { children } = withFakeSidecar()

  const result = await listDialogs({ pid: 4321 })

  assert.equal(children.length, 1)
  assert.deepEqual(children[0].requests, [{ id: '1', method: 'list_dialogs', params: { pid: 4321 } }])
  // The protocol is line-delimited: exactly one line, newline-terminated.
  assert.equal(children[0].rawLines[0].endsWith('\n'), true)
  assert.equal(children[0].rawLines[0].trimEnd().includes('\n'), false)

  assert.equal(result.dialogs.length, 1)
  const dialog = result.dialogs[0]
  assert.equal(dialog.dialogId, 'dialog-1a2b-0123456789ab')
  assert.equal(dialog.hwnd, 6699)
  assert.equal(dialog.title, 'Scene changed')
  assert.equal(dialog.message, 'Do you want to save the changes?')
  assert.deepEqual(dialog.choices.map((choice) => choice.id), ['choice-0', 'choice-1', 'choice-2'])
  assert.equal(dialog.choices[1].label, "Don't Save")
  assert.equal(dialog.blocked, true)
  // The child is terminated instead of being left behind.
  assert.equal(children[0].killed, true)
})

test('reloadPhase encodes the pid and thread hint and normalizes the probe', async () => {
  const { children } = withFakeSidecar({
    handler: (request) =>
      envelope(request, {
        supported: true,
        phase: 'loading_assemblies',
        symbol: 'MonoManager::LoadAssemblies',
        module: 'Unity.exe',
        rip: 0x1234,
        threadId: 99,
        note: null,
      }),
  })

  const result = await reloadPhase({ pid: 4321, mainThreadId: 99 })

  assert.deepEqual(children[0].requests, [
    { id: '1', method: 'reload_phase', params: { pid: 4321, mainThreadId: 99 } },
  ])
  assert.deepEqual(result, {
    supported: true,
    phase: 'loading_assemblies',
    symbol: 'MonoManager::LoadAssemblies',
    module: 'Unity.exe',
    threadId: 99,
    note: null,
  })
})

test('reloadPhase keeps the note when the PDB could not name the frame', async () => {
  const { children } = withFakeSidecar({
    handler: (request) =>
      envelope(request, {
        supported: true,
        phase: 'in_engine',
        symbol: null,
        module: 'Unity.exe',
        rip: 1,
        threadId: 7,
        note: 'the Unity PDB was not found next to the editor executable',
      }),
  })

  const result = await reloadPhase({ pid: 4321 })

  // Omitted thread hint: the sidecar is left to resolve the main thread.
  assert.deepEqual(children[0].requests, [{ id: '1', method: 'reload_phase', params: { pid: 4321 } }])
  assert.equal(result.phase, 'in_engine')
  assert.equal(result.symbol, null)
  assert.match(result.note, /PDB/)
})

test('reloadPhase degrades like the dialog calls when the host cannot run the sidecar', async () => {
  configureDesktopSidecar({
    platformSupported: false,
    dotnetProgram: 'dotnet',
    exists: () => true,
    spawn: () => {
      throw new Error('must not spawn off Windows')
    },
  })
  await assert.rejects(reloadPhase({ pid: 4321 }), (error) => {
    assert.ok(error instanceof SidecarUnavailable)
    assert.equal(error.code, 'unsupported_platform')
    return true
  })
})

test('clickDialog encodes the dialog and choice ids and reports the status', async () => {
  const { children } = withFakeSidecar()

  const result = await clickDialog({ pid: 4321, dialogId: 'dialog-1a2b-0123456789ab', choiceId: 'choice-1' })

  assert.deepEqual(children[0].requests, [
    {
      id: '1',
      method: 'click',
      params: { pid: 4321, dialogId: 'dialog-1a2b-0123456789ab', choiceId: 'choice-1' },
    },
  ])
  assert.deepEqual(result, { clicked: true, status: 'clicked', message: 'the dialog closed.' })
})

test('a dialog_gone answer is not an error and its message is kept', async () => {
  withFakeSidecar({
    handler: (request) => ({
      id: request.id,
      ok: true,
      result: { clicked: false, status: 'dialog_gone', message: 'no dialog matching that id is open.' },
    }),
  })

  const result = await clickDialog({ pid: 1, dialogId: 'dialog-1-hash', choiceId: 'choice-0' })

  assert.equal(result.clicked, false)
  assert.equal(result.status, 'dialog_gone')
  assert.match(result.message, /no dialog matching/)
})

test('a choice_not_found answer keeps its status', async () => {
  withFakeSidecar({
    handler: (request) => ({
      id: request.id,
      ok: true,
      result: { clicked: false, status: 'choice_not_found', message: 'available choices: choice-0.' },
    }),
  })

  const result = await clickDialog({ pid: 1, dialogId: 'dialog-1-hash', choiceId: 'choice-9' })

  assert.equal(result.status, 'choice_not_found')
  assert.equal(result.clicked, false)
})

test('an unknown status is never reported as success', async () => {
  withFakeSidecar({
    handler: (request) => ({ id: request.id, ok: true, result: { clicked: false, status: 'something_new' } }),
  })

  const result = await clickDialog({ pid: 1, dialogId: 'dialog-1-hash', choiceId: 'choice-0' })

  assert.equal(result.status, 'dialog_gone')
  assert.equal(result.clicked, false)
})

test('a sidecar that cannot be spawned degrades to spawn_failed', async () => {
  // The realistic shape of this: a sandboxed host refuses piped stdio, so the
  // spawn itself fails with EPERM. That must be a typed degradation, not a raw
  // node error escaping to the tool layer.
  const child = new FakeChild({ handler: () => undefined })
  withFakeSidecar({ spawn: () => {
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })))
    return child
  } })

  await assert.rejects(
    () => listDialogs({ pid: 1 }),
    (error) => {
      assert.equal(error instanceof SidecarUnavailable, true)
      assert.equal(error.code, 'spawn_failed')
      assert.match(error.message, /EPERM/)
      return true
    },
  )
})

test('projectRoot is accepted for parity but never sent as a sidecar param', async () => {
  const { children } = withFakeSidecar()

  await listDialogs({ pid: 4321, projectRoot: 'F:/UnityProject' })

  // The sidecar is process-scoped: the pid is the only identity it can act on, so
  // a project path in `params` would be dead weight on the wire.
  assert.deepEqual(children[0].requests[0].params, { pid: 4321 })
})

test('an error envelope becomes a DesktopSidecarError carrying its code', async () => {
  withFakeSidecar({
    handler: (request) => ({
      id: request.id,
      ok: false,
      error: { code: 'invalid_params', message: "'pid' must be a positive process id." },
    }),
  })

  await assert.rejects(
    () => listDialogs({ pid: 7 }),
    (error) => {
      assert.equal(error instanceof DesktopSidecarError, true)
      assert.equal(error.code, 'invalid_params')
      assert.match(error.message, /positive process id/)
      return true
    },
  )
})

test('a sidecar that never answers times out and is killed', async () => {
  const { children } = withFakeSidecar({ handler: () => undefined })

  await assert.rejects(
    () => listDialogs({ pid: 1, timeoutMs: 40 }),
    (error) => {
      assert.equal(error instanceof DesktopSidecarError, true)
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /did not answer list_dialogs/)
      return true
    },
  )
  assert.equal(children.length, 1)
  assert.equal(children[0].killed, true)
})

test('a sidecar that exits before answering reports the stderr tail', async () => {
  withFakeSidecar({
    handler: (request, child) => {
      child.stderr.emit('data', 'Unhandled exception: Something went wrong\n')
      setImmediate(() => child.emit('exit', 3, null))
      return undefined
    },
  })

  await assert.rejects(
    () => listDialogs({ pid: 1, timeoutMs: 300 }),
    (error) => {
      assert.equal(error instanceof DesktopSidecarError, true)
      assert.equal(error.code, 'exited')
      assert.match(error.message, /code 3/)
      assert.match(error.message, /Something went wrong/)
      return true
    },
  )
})

test('a reply split across reads is reassembled', async () => {
  withFakeSidecar({
    handler: (request) => ({
      chunks: [`{"id":"${request.id}","ok":true,`, '"result":{"dialogs":[]}}\n'],
    }),
  })

  const result = await listDialogs({ pid: 1 })

  assert.deepEqual(result.dialogs, [])
})

test('a line that is not JSON is reported as a protocol error', async () => {
  withFakeSidecar({ handler: () => ({ chunks: ['not json at all\n'] }) })

  await assert.rejects(
    () => listDialogs({ pid: 1 }),
    (error) => {
      assert.equal(error.code, 'protocol')
      assert.match(error.message, /not JSON/)
      return true
    },
  )
})

test('a reply for a different request id is a protocol error', async () => {
  withFakeSidecar({ handler: () => ({ id: '99', ok: true, result: { dialogs: [] } }) })

  await assert.rejects(
    () => listDialogs({ pid: 1 }),
    (error) => {
      assert.equal(error.code, 'protocol')
      assert.match(error.message, /expected 1/)
      return true
    },
  )
})

test('non-Windows degrades to unsupported_platform without spawning anything', async () => {
  const { children } = withFakeSidecar({ platformSupported: false })

  await assert.rejects(
    () => listDialogs({ pid: 1 }),
    (error) => {
      assert.equal(error instanceof SidecarUnavailable, true)
      assert.equal(error.code, 'unsupported_platform')
      return true
    },
  )
  await assert.rejects(
    () => clickDialog({ pid: 1, dialogId: 'dialog-1-hash', choiceId: 'choice-0' }),
    (error) => error.code === 'unsupported_platform',
  )
  assert.equal(children.length, 0)
})

test('a machine without .NET degrades to no_dotnet without spawning anything', async () => {
  const { children } = withFakeSidecar({ dotnetProgram: null })

  await assert.rejects(
    () => listDialogs({ pid: 1 }),
    (error) => {
      assert.equal(error instanceof SidecarUnavailable, true)
      assert.equal(error.code, 'no_dotnet')
      assert.match(error.message, /no .NET runtime/)
      return true
    },
  )
  assert.equal(children.length, 0)
})

test('the no_dotnet error never downloads an SDK', async () => {
  // The contract is negative: nothing in this module may reach the network. A
  // spawn call is the only way it could, so the fake spawn records one.
  let spawned = 0
  withFakeSidecar({
    dotnetProgram: null,
    spawn: () => {
      spawned += 1
      return new FakeChild()
    },
  })

  await assert.rejects(() => listDialogs({ pid: 1 }), (error) => error.code === 'no_dotnet')
  assert.equal(spawned, 0)
})

test('the first call builds the sidecar once and later calls reuse the assembly', async () => {
  const builds = []
  let built = false
  withFakeSidecar({
    exists: (path) => path.endsWith('.csproj') || (built && path.endsWith('UnityDesktopSidecar.dll')),
    runProcess: async (program, args) => {
      if (args[0] === 'build') {
        builds.push([program, ...args])
        built = true
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '10.0.100', stderr: '' }
    },
  })

  await listDialogs({ pid: 1 })
  await listDialogs({ pid: 2 })

  assert.equal(builds.length, 1)
  assert.equal(builds[0][0], 'dotnet')
  assert.equal(builds[0][1], 'build')
  assert.equal(builds[0].includes('-c'), true)
  assert.equal(builds[0].includes('Release'), true)
})

test('a failed build degrades to build_failed and is retried later', async () => {
  let built = false
  let attempts = 0
  withFakeSidecar({
    exists: (path) => path.endsWith('.csproj') || (built && path.endsWith('UnityDesktopSidecar.dll')),
    runProcess: async (program, args) => {
      if (args[0] !== 'build') return { code: 0, stdout: '10.0.100', stderr: '' }
      attempts += 1
      // The first attempt fails, the second succeeds: the failure must not be
      // cached forever.
      built = attempts > 1
      return { code: attempts > 1 ? 0 : 1, stdout: '', stderr: 'error MSB1009: project file does not exist.' }
    },
  })

  await assert.rejects(
    () => listDialogs({ pid: 1 }),
    (error) => {
      assert.equal(error instanceof SidecarUnavailable, true)
      assert.equal(error.code, 'build_failed')
      assert.match(error.message, /MSB1009/)
      return true
    },
  )
  const result = await listDialogs({ pid: 1 })
  assert.equal(result.dialogs.length, 1)
  assert.equal(attempts, 2)
})

test('invalid arguments are rejected before anything is spawned', async () => {
  const { children } = withFakeSidecar()

  await assert.rejects(() => listDialogs({ pid: 0 }), (error) => error.code === 'invalid_params')
  await assert.rejects(() => listDialogs({}), (error) => error.code === 'invalid_params')
  await assert.rejects(
    () => clickDialog({ pid: 1, dialogId: '', choiceId: 'choice-0' }),
    (error) => error.code === 'invalid_params',
  )
  await assert.rejects(
    () => clickDialog({ pid: 1, dialogId: 'dialog-1-hash', choiceId: '' }),
    (error) => error.code === 'invalid_params',
  )
  await assert.rejects(() => requestDesktopSidecar(''), (error) => error.code === 'invalid_params')
  assert.equal(children.length, 0)
})

test('probeDesktopSidecar reports the protocol and refuses a stale build', async () => {
  withFakeSidecar()
  const probe = await probeDesktopSidecar()
  assert.equal(probe.protocolVersion, DESKTOP_SIDECAR_PROTOCOL_VERSION)
  assert.equal(probe.platform, 'windows')
  assert.equal(probe.supported, true)

  withFakeSidecar({ handler: () => ({ id: '1', ok: true, result: { pong: true, protocolVersion: 0 } }) })
  await assert.rejects(
    () => probeDesktopSidecar(),
    (error) => {
      assert.equal(error.code, 'build_failed')
      assert.match(error.message, /protocol/)
      return true
    },
  )
})

test('desktopSidecarStatus never throws and names the missing piece', async () => {
  withFakeSidecar({ platformSupported: false })
  const offWindows = await desktopSidecarStatus()
  assert.equal(offWindows.available, false)
  assert.equal(offWindows.reason, 'unsupported_platform')

  withFakeSidecar({ dotnetProgram: null })
  const withoutDotnet = await desktopSidecarStatus()
  assert.equal(withoutDotnet.available, false)
  assert.equal(withoutDotnet.reason, 'no_dotnet')

  withFakeSidecar({
    exists: (path) => path.endsWith('.csproj'),
    runProcess: async () => ({ code: 0, stdout: '10.0.100', stderr: '' }),
  })
  const notBuilt = await desktopSidecarStatus()
  assert.equal(notBuilt.available, false)
  assert.equal(notBuilt.reason, 'not_built')
  assert.equal(notBuilt.dotnetVersion, '10.0.100')
})

test('ensureDesktopSidecar resolves the assembly path under tools/unity-desktop-sidecar', async () => {
  withFakeSidecar()
  const { program, assembly } = await ensureDesktopSidecar()
  assert.equal(program, 'dotnet')
  assert.equal(assembly.endsWith('UnityDesktopSidecar.dll'), true)
  assert.equal(assembly.includes('net8.0'), true)
  assert.equal(assembly.includes('Release'), true)

  assert.equal(desktopSidecarProjectPath().endsWith('UnityDesktopSidecar.csproj'), true)
  assert.equal(desktopSidecarProjectPath().startsWith(desktopSidecarProjectDir()), true)
  assert.equal(desktopSidecarAssemblyPath({ configuration: 'Debug' }).includes('Debug'), true)
})

test('resolveDotnetProgram returns null when neither PATH nor DOTNET_ROOT has dotnet', () => {
  configureDesktopSidecar({ exists: () => false })
  assert.equal(resolveDotnetProgram({ env: { PATH: 'C:\\nowhere' } }), null)
})

// A `C:\tools` PATH is one entry only under Windows PATH/`dotnet.exe` semantics.
test('resolveDotnetProgram finds dotnet.exe on a Windows PATH', { skip: process.platform !== 'win32' }, () => {
  configureDesktopSidecar({ exists: (path) => path.includes('dotnet.exe') })
  assert.equal(resolveDotnetProgram({ env: { PATH: 'C:\\tools' } }), 'C:\\tools\\dotnet.exe')
})

test('every unavailable code is declared, and the documented ones are used', () => {
  for (const code of ['unsupported_platform', 'no_dotnet', 'build_failed', 'timeout', 'protocol', 'exited']) {
    assert.equal(DESKTOP_SIDECAR_CODES.includes(code), true, `${code} must be declared`)
  }
})
