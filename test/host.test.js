import { mkdtemp, mkdir, writeFile, symlink, rename, rm, chmod, realpath, opendir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, createHandlers } from '../src/index.js'
import { discover, sessionRoot } from '../src/workspaces.js'
import { launchVSCode, resolveVSCode } from '../src/vscode.js'

const fn = (kind, body, host = 'localhost:2345') => new Request('http://dsh.internal/api/vscode-workspace/' + kind, {
  method: 'POST', headers: { host, 'content-type': 'application/json' }, body: JSON.stringify(body),
})
async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'dsh-vscode-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'workspace')
  const outside = path.join(dir, 'outside')
  await mkdir(root)
  await mkdir(outside)
  const hits = []
  const registry = { values: [{ id: 'workspace-id', path: root, sessionIds: ['session-here', 'session-other'] }], list() { return this.values } }
  const cwds = new Map([['session-here', root], ['session-other', root]])
  const sessionCtx = { sessions: { get: id => cwds.has(id) ? { header: { cwd: cwds.get(id) } } : undefined }, get: () => undefined }
  const resolveRoot = id => sessionRoot(sessionCtx, id)
  let now = 1000
  const handlers = createHandlers({ resolveRoot, env: {}, now: () => now, resolveEditor: async () => '/trusted/code',
    launch: async (editor, target) => { hits.push({ editor, target }) } })
  return { dir, root, outside, handlers, hits, registry, cwds, resolveRoot, advance: () => { now += 120_001 } }
}
const call = async (handlers, kind, body, host) => {
  const response = await handlers[kind](fn(kind, body, host))
  return { status: response.status, body: await response.json() }
}

test('finds sorted real workspace files, skips symlinks and ignored directories, exposes only relative labels', async t => {
  const { root, outside, handlers } = await fixture(t)
  for (const name of ['nested', '.git', 'node_modules']) await mkdir(path.join(root, name))
  for (const name of ['z.code-workspace', 'nested/a.code-workspace', 'nested/not-workspace.txt', '.git/hidden.code-workspace',
    'node_modules/skip.code-workspace']) await writeFile(path.join(root, name), '{}')
  await writeFile(path.join(outside, 'escape.code-workspace'), '{}')
  if (process.platform !== 'win32') {
    await symlink(outside, path.join(root, 'linked-dir'))
    await symlink(path.join(outside, 'escape.code-workspace'), path.join(root, 'linked-file.code-workspace'))
  }
  const { status, body } = await call(handlers, 'list', { sessionId: 'session-here' })
  assert.equal(status, 200)
  assert.deepEqual(body.files.map(file => file.label), ['nested/a.code-workspace', 'z.code-workspace'])
  assert.equal(body.truncated, false)
  assert.ok(!JSON.stringify(body).includes(root))
})

test('opaque IDs are session-scoped, expire, and refuse replacement; folder action targets the session directory', async t => {
  const { root, handlers, hits, advance } = await fixture(t)
  const file = path.join(root, 'with space & code.code-workspace')
  await writeFile(file, '{}')
  const list = () => call(handlers, 'list', { sessionId: 'session-here' })
  const open = (sessionId, fileId) => call(handlers, 'open', fileId === undefined ? { sessionId } : { sessionId, fileId })
  const id = (await list()).body.files[0].id
  assert.deepEqual(await open('session-other', id), { status: 409, body: { code: 'file-unavailable' } })
  assert.deepEqual(await open('session-here', id), { status: 200, body: { opened: true } })
  assert.deepEqual(await open('session-here'), { status: 200, body: { opened: true } })
  assert.deepEqual(hits, [{ editor: '/trusted/code', target: file }, { editor: '/trusted/code', target: root }])
  await rename(file, path.join(root, 'old'))
  await writeFile(file, '{"replaced":true}')
  assert.equal((await open('session-here', id)).status, 409)
  const newId = (await list()).body.files[0].id
  advance()
  assert.equal((await open('session-here', newId)).status, 409)
  assert.equal(hits.length, 2)
})

test('denies raw paths, remote frontend, unknown session and local Host via SSH', async t => {
  const { handlers, resolveRoot, root, hits } = await fixture(t)
  assert.equal((await call(handlers, 'open', { sessionId: 'session-here', path: root })).status, 400)
  assert.equal((await call(handlers, 'open', { sessionId: 'session-here' }, 'https.rebound.test')).status, 403)
  assert.equal((await call(handlers, 'open', { sessionId: 'missing' })).status, 404)
  assert.equal((await call(handlers, 'open', { sessionId: 's'.repeat(1100) })).status, 400)
  const ssh = createHandlers({ resolveRoot, env: { SSH_TTY: '/dev/pts/1' } })
  assert.equal((await call(ssh, 'list', { sessionId: 'session-here' })).status, 403)
  assert.deepEqual(hits, [])
})

test('bounded discovery and abort do not yield unrestricted traversal', async t => {
  const { root } = await fixture(t)
  await mkdir(path.join(root, 'dir'))
  await writeFile(path.join(root, 'dir', 'deep.code-workspace'), '{}')
  await writeFile(path.join(root, 'one.code-workspace'), '{}')
  await writeFile(path.join(root, 'two.code-workspace'), '{}')
  const shallow = await discover(root, undefined, { entries: 20, depth: 0, files: 1 })
  assert.equal(shallow.truncated, true)
  assert.equal(shallow.files.length, 1)
  const stopped = await discover(root, AbortSignal.abort())
  assert.deepEqual(stopped, { files: [], truncated: true })
})

test('executable lookup refuses a workspace-local PATH and symlinked local binary', { skip: process.platform === 'win32' }, async t => {
  const { root, outside } = await fixture(t)
  const local = path.join(root, 'code')
  const wanted = path.join(outside, 'code')
  await writeFile(local, '#!/bin/sh\nexit 0\n')
  await chmod(local, 0o755)
  await symlink(local, wanted)
  assert.equal(await resolveVSCode(root, { PATH: [root, outside, '.'].join(path.delimiter) }, 'linux'), undefined)
  await rm(wanted)
  await writeFile(wanted, '#!/bin/sh\nexit 0\n')
  await chmod(wanted, 0o755)
  assert.equal(await resolveVSCode(root, { PATH: [root, outside].join(path.delimiter) }, 'linux'), wanted)
})

test('launch uses one literal argv path, never a shell, and drops Electron boot env', async () => {
  let captured
  let unref = false
  const stub = new EventEmitter()
  stub.unref = () => { unref = true }
  const env = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: 'bad' }
  const target = '/some folder/it;still & literal.code-workspace'
  const launch = launchVSCode('/absolute/code', target, env, (...args) => {
    captured = args
    queueMicrotask(() => stub.emit('spawn'))
    return stub
  })
  await launch
  assert.deepEqual(captured, ['/absolute/code', [target], {
    shell: false, detached: true, stdio: 'ignore', env: { PATH: '/usr/bin' }, windowsHide: false,
  }])
  assert.ok(unref)
})

test('mounts only exact POST owner Connection routes through lifecycle', () => {
  const routes = []
  apply({
    sessions: { get: () => undefined },
    connection: { fetch: { register: route => { routes.push(route); return () => {} } } },
    effect: fn => fn(),
  })
  assert.deepEqual(routes.map(({ path, methods, requestBody }) => ({ path, methods, requestBody })), [
    { path: '/api/vscode-workspace/list', methods: ['POST'], requestBody: 'buffered' },
    { path: '/api/vscode-workspace/open', methods: ['POST'], requestBody: 'buffered' },
  ])
})

test('shallow workspace files survive discovery budget consumed by an earlier deep subtree', async t => {
  const { root } = await fixture(t)
  for (const folder of ['branch-a', 'branch-b']) await mkdir(path.join(root, folder))
  await writeFile(path.join(root, 'root.code-workspace'), '{}')
  // Directory enumeration order is filesystem-dependent. Make the actual first
  // directory noisy while putting both first-depth examples in the later one.
  const folders = []
  for await (const item of await opendir(root)) if (item.isDirectory()) folders.push(item.name)
  const [first, second] = folders
  assert.ok(first && second)
  const noise = path.join(root, first, 'deep')
  await mkdir(noise)
  for (let i = 0; i < 12; i++) await writeFile(path.join(noise, 'plain-' + i), '')
  for (const name of ['first.code-workspace', 'second.code-workspace']) {
    await writeFile(path.join(root, second, name), '{}')
  }
  const result = await discover(root, undefined, { entries: 9, depth: 8, files: 100 })
  assert.deepEqual(result.files.map(file => file.label), [
    second + '/first.code-workspace', second + '/second.code-workspace', 'root.code-workspace',
  ])
  assert.equal(result.truncated, true)
})

test('one unreadable directory marks discovery incomplete without hiding readable workspace files', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const { root } = await fixture(t)
  const locked = path.join(root, 'locked')
  await mkdir(locked)
  await writeFile(path.join(locked, 'unreadable.code-workspace'), '{}')
  await writeFile(path.join(root, 'readable.code-workspace'), '{}')
  try {
    await chmod(locked, 0)
    const result = await discover(root)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.files.map(file => file.label), ['readable.code-workspace'])
  } finally { await chmod(locked, 0o700) }
})

test('each session cwd scopes discovery, regardless of distinct adjacent workspace and rejected cwd field', async t => {
  const { root, outside, cwds, handlers } = await fixture(t)
  cwds.set('session-outside', outside)
  await writeFile(path.join(root, 'inside.code-workspace'), '{}')
  await writeFile(path.join(outside, 'outside.code-workspace'), '{}')
  assert.equal((await call(handlers, 'list', { sessionId: 'session-here', cwd: outside })).status, 400)
  for (const [sessionId, label] of [['session-here', 'inside.code-workspace'], ['session-outside', 'outside.code-workspace']]) {
    const result = await call(handlers, 'list', { sessionId })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.files.map(file => file.label), [label])
  }
})

test('a queued workspace symlink or Windows junction cannot introduce outside files', async t => {
  const { root, outside, handlers } = await fixture(t)
  await writeFile(path.join(outside, 'outside.code-workspace'), '{}')
  await symlink(outside, path.join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir')
  const result = await call(handlers, 'list', { sessionId: 'session-here' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.files, [])
  assert.equal(result.body.truncated, false)
})

test('listing does not wait for or depend on editor discovery; opening still checks availability', async t => {
  const { root, resolveRoot } = await fixture(t)
  await writeFile(path.join(root, 'readable.code-workspace'), '{}')
  let lookups = 0
  const handlers = createHandlers({ resolveRoot, env: {}, resolveEditor: async () => { ++lookups } })
  const list = await call(handlers, 'list', { sessionId: 'session-here' })
  assert.equal(list.status, 200)
  assert.equal(list.body.files[0].label, 'readable.code-workspace')
  assert.equal(lookups, 0)
  const open = await call(handlers, 'open', { sessionId: 'session-here' })
  assert.deepEqual(open, { status: 503, body: { code: 'vscode-unavailable' } })
  assert.equal(lookups, 1)
})

test('slow post-menu discovery still returns a real root file after the native menu deadline', async t => {
  const { root, resolveRoot } = await fixture(t)
  await writeFile(path.join(root, 'T00.code-workspace'), '{}')
  const handlers = createHandlers({
    resolveRoot, env: {},
    discoverFiles: async (...args) => {
      // Model a busy filesystem at the first scan operation. This exceeds
      // both 0.1.1's Host deadline and DSH's native menu deadline.
      await delay(1100)
      return discover(...args)
    },
  })
  const result = await call(handlers, 'list', { sessionId: 'session-here' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.files.map(file => file.label), ['T00.code-workspace'])
  assert.equal(result.body.truncated, false)
})

test('a dismissed menu scan cannot overwrite a newer listing in the same session', async t => {
  const { root, resolveRoot } = await fixture(t)
  await writeFile(path.join(root, 'T00.code-workspace'), '{}')
  let finishFirst
  let beginFirst
  const blocked = new Promise(resolve => { finishFirst = resolve })
  const started = new Promise(resolve => { beginFirst = resolve })
  let scans = 0
  const handlers = createHandlers({
    resolveRoot, env: {}, resolveEditor: async () => '/trusted/code', launch: async () => {},
    discoverFiles: async (...args) => {
      if (++scans === 1) {
        beginFirst()
        await blocked
      }
      return discover(...args)
    },
  })
  const controller = new AbortController()
  const initial = handlers.list(new Request(fn('list', { sessionId: 'session-here' }), { signal: controller.signal }))
  await started
  controller.abort()
  const latest = await call(handlers, 'list', { sessionId: 'session-here' })
  assert.equal(latest.status, 200)
  finishFirst()
  assert.equal((await initial).status, 409)
  const open = await call(handlers, 'open', { sessionId: 'session-here', fileId: latest.body.files[0].id })
  assert.deepEqual(open, { status: 200, body: { opened: true } })
})

test('native schema defaults to depth 2 and only accepts whole depths 0–8', async () => {
  const { Config } = await import('../src/index.js')
  assert.equal(Config({}).searchDepth.get(), 2)
  for (const n of [0, 2, 8]) assert.equal(Config({ searchDepth: n }).searchDepth.get(), n)
  for (const n of [-1, 1.25, 9, '2']) assert.throws(() => Config({ searchDepth: n }))
})

test('configured depth is live, root is 0, and intentionally deeper files do not mark results incomplete', async t => {
  const { root, resolveRoot } = await fixture(t)
  await mkdir(path.join(root, 'one', 'two', 'three'), { recursive: true })
  const labels = ['root.code-workspace','one/one.code-workspace',
    'one/two/two.code-workspace','one/two/three/three.code-workspace']
  for (const label of labels) await writeFile(path.join(root, label), '{}')
  let depth
  const handlers = createHandlers({ resolveRoot, env: {}, getSearchDepth: () => depth })
  for (const [setting, expected] of [[undefined, 3], [0, 1], [1, 2], [2, 3], [3, 4], [8, 4], [99, 3]]) {
    depth = setting
    const found = (await call(handlers, 'list', { sessionId: 'session-here' })).body
    assert.equal(found.truncated, false)
    assert.deepEqual(found.files.map(file => file.label).sort(), labels.slice(0, expected).sort())
  }
})

test('the mounted Host uses live then stored session cwd, never an unrelated registered root', async t => {
  const { root, outside, registry } = await fixture(t)
  await writeFile(path.join(root, 'wrong-root.code-workspace'), '{}')
  await writeFile(path.join(outside, 'T00.code-workspace'), '{}')
  const live = new Map([
    ['session-here', { header: { cwd: outside } }],
    ['session-without-cwd', { header: {} }],
    ['not-absolute', { header: { cwd: '.' } }],
  ])
  registry.values[0].sessionIds.push('session-without-cwd')
  const stored = new Map([
    ['session-stored', { header: { cwd: outside } }],
    ['session-without-cwd', { header: { cwd: outside } }],
  ])
  const handlers = {}
  apply({
    workspaceRegistry: registry,
    sessions: { get: id => live.get(id) },
    get: key => key === 'sessionPersistence' ? { stat: async id => stored.get(id) } : undefined,
    connection: { fetch: { register: item => { handlers[item.path.split('/').at(-1)] = item.fetch; return () => {} } } },
    effect: init => init(),
  }, {})
  for (const id of ['session-here', 'session-stored']) {
    const found = await call(handlers, 'list', { sessionId: id })
    assert.equal(found.status, 200)
    assert.deepEqual(found.body.files.map(file => file.label), ['T00.code-workspace'])
  }
  for (const id of ['session-without-cwd', 'not-absolute', 'unknown']) {
    assert.equal((await call(handlers, 'list', { sessionId: id })).status, 404)
  }
})

test('changing a live session cwd invalidates already-listed file IDs', async t => {
  const { root, outside, handlers, hits, cwds } = await fixture(t)
  await writeFile(path.join(root, 'T00.code-workspace'), '{}')
  await writeFile(path.join(outside, 'T00.code-workspace'), '{}')
  const sessionId = 'session-here'
  const listed = await call(handlers, 'list', { sessionId })
  cwds.set(sessionId, outside)
  assert.deepEqual(await call(handlers, 'open', { sessionId, fileId: listed.body.files[0].id }),
    { status: 409, body: { code: 'file-unavailable' } })
  assert.deepEqual(hits, [])
})

test('a host move switches listing and both launch actions, invalidating the old file offer', async t => {
  const { root, outside, hits } = await fixture(t)
  const session = { header: { cwd: root } }
  let active = root
  const dirs = { get: () => active, environment: () => undefined }
  const ctx = { sessions: { get: () => session }, get: key => key === 'workingDirectory' ? dirs : undefined }
  const handlers = createHandlers({
    resolveRoot: id => sessionRoot(ctx, id), env: {},
    resolveEditor: async () => '/trusted/code',
    launch: async (_editor, target) => { hits.push(target) },
  })
  const request = { sessionId: 'fixture' }
  await writeFile(path.join(root, 'A.code-workspace'), '{}')
  await writeFile(path.join(outside, 'B.code-workspace'), '{}')
  const before = await call(handlers, 'list', request)
  assert.deepEqual(before.body.files.map(file => file.label), ['A.code-workspace'])
  active = outside
  const old = await call(handlers, 'open', { ...request, fileId: before.body.files[0].id })
  assert.deepEqual(old, { status: 409, body: { code: 'file-unavailable' } })
  const after = await call(handlers, 'list', request)
  assert.deepEqual(after.body.files.map(file => file.label), ['B.code-workspace'])
  assert.equal((await call(handlers, 'open', request)).status, 200)
  assert.equal((await call(handlers, 'open', { ...request, fileId: after.body.files[0].id })).status, 200)
  assert.deepEqual(hits, [outside, path.join(outside, 'B.code-workspace')])
})

test('an exact cold observation supplies the active worktree; unresolved or non-local directories do not fall back', async t => {
  const { root, outside } = await fixture(t)
  const session = { header: { cwd: root } }
  const dirs = { get: () => outside, environment: () => ({ id: 'remote', cwd: '/non-local' }) }
  let live
  let releases = 0
  let values = { workingDirectory: outside, workingDirectoryEnvironment: null }
  const query = {
    observeSession: async () => ({
      header: session.header,
      projections: { values },
      [Symbol.dispose]() { releases++ },
    }),
  }
  const ctx = {
    sessions: { get: () => live },
    get: key => ({ workingDirectory: dirs, sessionQuery: query })[key],
  }
  assert.equal((await sessionRoot(ctx, 'fixture')).canonical, outside)
  values = { workingDirectory: root, workingDirectoryEnvironment: { id: 'remote', cwd: root } }
  assert.equal(await sessionRoot(ctx, 'fixture'), undefined)
  values = { workingDirectory: root }
  assert.equal(await sessionRoot(ctx, 'fixture'), undefined)
  assert.equal(releases, 3)
  live = session
  assert.equal(await sessionRoot(ctx, 'fixture'), undefined)
  dirs.environment = () => undefined
  dirs.get = () => path.join(outside, 'missing')
  assert.equal(await sessionRoot(ctx, 'fixture'), undefined)
  assert.equal(releases, 3)
})

// Hosts using the renamed execution-host accessor also use the matching projection.
test('new host accessor follows an active checkout and refuses a non-local host', async t => {
  const { root, outside } = await fixture(t)
  const live = { header: { cwd: root } }
  let selected
  const ctx = { sessions: { get: () => live }, get: key => key === 'workingDirectory'
    ? { get: () => outside, host: () => selected } : undefined }
  const active = await sessionRoot(ctx, 'session')
  assert.equal(active?.canonical, outside)
  assert.equal(active?.originalRoot, root)
  selected = { id: 'fixture-host', cwd: outside }
  assert.equal(await sessionRoot(ctx, 'session'), undefined)
})

test('new cold projections follow the current checkout, missing or non-local never falls back to the header', async t => {
  const { root, outside } = await fixture(t)
  let released = 0
  let values = { workingDirectory: outside, workingDirectoryHost: null }
  const ctx = { sessions: { get: () => undefined }, get: key => ({
    workingDirectory: { get() {}, host() {} },
    sessionQuery: { observeSession: async () => ({ header: { cwd: root }, projections: { values }, [Symbol.dispose]() { released++ } }) },
    sessionPersistence: { stat: async () => ({ header: { cwd: root } }) },
  })[key] }
  assert.equal((await sessionRoot(ctx, 'session'))?.canonical, outside)
  values = { workingDirectory: outside, workingDirectoryHost: { id: 'fixture-host', cwd: outside } }
  assert.equal(await sessionRoot(ctx, 'session'), undefined)
  values = { workingDirectory: outside, workingDirectoryEnvironment: null }
  assert.equal(await sessionRoot(ctx, 'session'), undefined)
  assert.equal(released, 3)
})

test('a legacy cold session keeps its persisted header directory without new host services', async t => {
  const { root } = await fixture(t)
  const ctx = {
    sessions: { get: () => undefined },
    get: key => key === 'sessionPersistence' ? { stat: async () => ({ header: { cwd: root } }) } : undefined,
  }
  assert.equal((await sessionRoot(ctx, 'legacy')).canonical, root)
})

test('a moved session still rejects an editor binary under its original checkout', { skip: process.platform === 'win32' }, async t => {
  const { dir, root, outside } = await fixture(t)
  const bin = path.join(dir, 'trusted')
  await mkdir(bin)
  for (const folder of [root, outside, bin]) await writeFile(path.join(folder, 'code'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const executable = await resolveVSCode(outside, { PATH: [root, outside, bin].join(path.delimiter) }, 'linux', root)
  assert.equal(executable, path.join(bin, 'code'))
})
