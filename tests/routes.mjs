/**
 * dsh-restart route tests.
 *
 * Drives the /api/dsh-restart/* handlers directly with synthetic req/res
 * objects, so the panel's whole data path is verified without a restart, a
 * browser, or a real HTTP server. The restart POST is deliberately exercised
 * only through its guard (wrong method / cross-site): a successful restart
 * would end this test process — tests/handoff.mjs covers that path for real.
 */

import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = await mkdtemp(path.join(tmpdir(), 'dsh-restart-routes-'))
process.env.DSH_RESTART_HOME = HOME
// A port nothing else on this machine uses: these tests must not depend on (or
// be disturbed by) whatever happens to be listening on the real fallback port.
const TEST_FALLBACK_PORT = 3999
await writeFile(path.join(HOME, 'config.json'), JSON.stringify({ fallbackPort: TEST_FALLBACK_PORT }))

const { apply, makeRoutes, RESTART_API, loadConfig, statusPath } = await import('../lib/index.js')

let passed = 0
let failed = 0

function check(label, condition, detail = '') {
  if (condition) {
    passed++
    console.log('  ✔ ' + label)
  } else {
    failed++
    console.error('  ✘ ' + label + (detail ? ' — ' + detail : ''))
  }
}

/** Minimal IncomingMessage stand-in (async-iterable so body reads work). */
function makeReq({ method = 'GET', url = '/', host = '127.0.0.1:3080', body = null, remote = '127.0.0.1', origin, headers: extraHeaders = {} } = {}) {
  const chunks = body === null ? [] : [Buffer.from(JSON.stringify(body))]
  const headers = { host, 'sec-fetch-site': 'same-origin', ...extraHeaders }
  if (origin !== undefined) headers.origin = origin
  return {
    method,
    url,
    socket: { remoteAddress: remote },
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** Minimal ServerResponse stand-in. */
function makeRes() {
  const state = { status: 0, headers: null, body: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers
    },
    end(payload) {
      state.body = payload ?? ''
    },
  }
}

/** Call one route and return { status, json, text }. */
async function call(routes, path, reqOptions = {}) {
  const route = routes.find((entry) => entry.path === path)
  if (route === undefined) throw new Error('no route for ' + path)
  const res = makeRes()
  await route.handler(makeReq({ url: path, ...reqOptions }), res)
  let json = null
  try {
    json = JSON.parse(res.state.body)
  } catch {
    json = null
  }
  return { status: res.state.status, json, text: res.state.body, headers: res.state.headers }
}

const routes = makeRoutes({ port: 4321, host: '127.0.0.1', url: 'http://127.0.0.1:4321' })

console.log('route table')

check('every advertised endpoint is registered', routes.length === Object.keys(RESTART_API).length, String(routes.length))
check('route paths are exact', routes.every((route) => route.kind === 'exact'))
const anonymousRoutes = new Set([RESTART_API.probe, RESTART_API.auth, RESTART_API.resume, RESTART_API.goto])
check(
  'only probe/auth/resume/goto are anonymous',
  routes.every((route) => route.auth === (anonymousRoutes.has(route.path) ? 'anonymous' : 'required')),
  routes.map((route) => `${route.path}=${route.auth}`).join(', '),
)

console.log('guards')

// A public Host reaches /status through DSH authentication; the route itself
// no longer rejects it. The auth metadata is asserted above.
const publicStatus = await call(routes, RESTART_API.status, { host: 'dsh.lessa.top', remote: '10.0.0.5' })
check('a public Host can reach the authenticated status route', publicStatus.status === 200, String(publicStatus.status))
check('a public status does not leak the launch token', publicStatus.json.authUrl === undefined, String(publicStatus.json.authUrl))

const crossSite = await call(routes, RESTART_API.status, { origin: 'https://evil.example' })
check('a cross-site origin is refused', crossSite.status === 403, String(crossSite.status))

const forwarded = await call(routes, RESTART_API.auth, {
  headers: { 'x-forwarded-for': '203.0.113.7' },
})
check('a forwarded request cannot read the token even from loopback', forwarded.status === 403, String(forwarded.status))

const sameOrigin = await call(routes, RESTART_API.probe, { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' })
check('a same-origin caller is allowed', sameOrigin.status === 200, String(sameOrigin.status))

const wrongMethod = await call(routes, RESTART_API.restart, { method: 'GET' })
check('GET /restart is refused (405)', wrongMethod.status === 405, String(wrongMethod.status))
check('...and never reaches the engine', !wrongMethod.text.includes('helperPid'), wrongMethod.text)

const badMethod = await call(routes, RESTART_API.probe, { method: 'POST' })
check('POST /probe is refused (405)', badMethod.status === 405, String(badMethod.status))

console.log('probe + status')

const probe = await call(routes, RESTART_API.probe)
check('probe reports this process', probe.json.pid === process.pid)
check('probe reports uptime', typeof probe.json.uptimeMs === 'number' && probe.json.uptimeMs >= 0)
check('probe responses are uncached', probe.headers['cache-control'] === 'no-store')

const status = await call(routes, RESTART_API.status)
check('status is ok', status.json.ok === true)
check('status describes the host', status.json.host.pid === process.pid)
check('status echoes the endpoint', status.json.host.port === 4321)
check('status exposes the console URL', status.json.consoleUrl === `http://127.0.0.1:${TEST_FALLBACK_PORT}`, status.json.consoleUrl)
check('status exposes the config', status.json.config.fallbackPort === TEST_FALLBACK_PORT)
check('status lists the endpoints', status.json.endpoints.restart === RESTART_API.restart)
check('status has no live helper', status.json.helperAlive === false)
check('status starts with empty history', Array.isArray(status.json.history) && status.json.history.length === 0)

console.log('auth url (local stale-tab recovery)')

const authRoute = await call(routes, RESTART_API.auth)
check('auth route answers without a cookie on loopback', authRoute.status === 200 && authRoute.json.ok === true)
check('auth route degrades to an empty URL with no provider', authRoute.json.authUrl === '', authRoute.json.authUrl)
check('auth route echoes the base URL', authRoute.json.origin === 'http://127.0.0.1:4321', authRoute.json.origin)
check('auth route reports this process', authRoute.json.pid === process.pid)
check('status carries the (absent) auth URL locally', status.json.authUrl === '', String(status.json.authUrl))

// The provider must be read per request, never pinned at mount: `dsh web` mints
// a new launch token on every boot, so a URL cached at mount would itself go stale.
let liveToken = 'http://127.0.0.1:4321/?token=FIRST'
const authRoutes = makeRoutes({
  port: 4321,
  host: '127.0.0.1',
  url: 'http://127.0.0.1:4321',
  authUrl: () => liveToken,
})
const firstAuth = await call(authRoutes, RESTART_API.auth)
check('the current token URL is served locally', firstAuth.json.authUrl === liveToken, firstAuth.json.authUrl)
liveToken = 'http://127.0.0.1:4321/?token=SECOND'
const secondAuth = await call(authRoutes, RESTART_API.auth)
check('a changed token is reflected immediately (not cached)', secondAuth.json.authUrl === liveToken, secondAuth.json.authUrl)
const statusWithAuth = await call(authRoutes, RESTART_API.status)
check('local status carries the current token URL', statusWithAuth.json.authUrl === liveToken, statusWithAuth.json.authUrl)
const publicStatusWithAuth = await call(authRoutes, RESTART_API.status, { host: 'dsh.lessa.top', remote: '10.0.0.5' })
check('public status never carries the token URL', publicStatusWithAuth.json.authUrl === undefined, String(publicStatusWithAuth.json.authUrl))
check('the auth route is registered', RESTART_API.auth === '/api/dsh-restart/auth')

const authForeign = await call(authRoutes, RESTART_API.auth, { remote: '10.0.0.5' })
check('the auth route stays loopback-only', authForeign.status === 403, String(authForeign.status))
const authPublic = await call(authRoutes, RESTART_API.auth, { host: 'dsh.lessa.top' })
check('the auth route refuses a public Host', authPublic.status === 403, String(authPublic.status))
const authForwarded = await call(authRoutes, RESTART_API.auth, { headers: { 'x-forwarded-host': 'dsh.lessa.top' } })
check('the auth route refuses forwarded requests', authForwarded.status === 403, String(authForwarded.status))
const authPost = await call(authRoutes, RESTART_API.auth, { method: 'POST' })
check('POST /auth is refused (405)', authPost.status === 405, String(authPost.status))

console.log('resume grant (restart-page recovery)')

const resumeGrant = {
  version: 1,
  token: 'test-resume-token',
  oldPid: 1,
  createdAt: Date.now(),
  expiresAt: Date.now() + 60_000,
}
await writeFile(path.join(HOME, 'resume-grant.json'), JSON.stringify(resumeGrant), { mode: 0o600 })
const resumeOk = await call(routes, RESTART_API.resume, {
  headers: { cookie: 'dsh-restart-resume=' + resumeGrant.token },
})
check('a valid resume cookie reaches the route', resumeOk.status === 200 && resumeOk.json.ok === true, String(resumeOk.status))
check('a resume response degrades to an empty token with no provider', resumeOk.json.authUrl === '', String(resumeOk.json.authUrl))
check('missing resume cookie is refused', (await call(routes, RESTART_API.resume)).status === 403)
check(
  'an invalid resume cookie is refused',
  (
    await call(routes, RESTART_API.resume, {
      headers: { cookie: 'dsh-restart-resume=expired-token' },
    })
  ).status === 403,
)
check('POST /resume is refused (405)', (await call(routes, RESTART_API.resume, { method: 'POST' })).status === 405)

console.log('stable entry (the address worth bookmarking locally)')

check('the goto route is registered', RESTART_API.goto === '/api/dsh-restart/goto')

const gotoNoProvider = await call(routes, RESTART_API.goto)
check('goto degrades to a plain root with no provider', gotoNoProvider.status === 303 && gotoNoProvider.headers.location === '/', String(gotoNoProvider.headers.location))
check('goto is never cached (a stale redirect would defeat it)', gotoNoProvider.headers['cache-control'] === 'no-store', String(gotoNoProvider.headers['cache-control']))

const gotoLive = await call(authRoutes, RESTART_API.goto)
check(
  'goto redirects to this process\u2019s current token',
  gotoLive.status === 303 && gotoLive.headers.location === '/?token=SECOND',
  String(gotoLive.headers.location),
)
liveToken = 'http://127.0.0.1:4321/?token=THIRD'
const gotoTokened = await call(authRoutes, RESTART_API.goto)
check('goto reads the token per request (not cached at mount)', gotoTokened.headers.location === '/?token=THIRD', String(gotoTokened.headers.location))
check(
  'goto is a RELATIVE redirect, so the tab keeps its own authority',
  typeof gotoTokened.headers.location === 'string' && gotoTokened.headers.location.startsWith('/') && !gotoTokened.headers.location.includes('127.0.0.1'),
  String(gotoTokened.headers.location),
)

const gotoForeign = await call(authRoutes, RESTART_API.goto, { remote: '10.0.0.5' })
check('the goto route stays loopback-only', gotoForeign.status === 403, String(gotoForeign.status))
const gotoPublic = await call(authRoutes, RESTART_API.goto, { host: 'dsh.lessa.top' })
check('the goto route refuses a public Host', gotoPublic.status === 403, String(gotoPublic.status))
const gotoPost = await call(authRoutes, RESTART_API.goto, { method: 'POST' })
check('POST /goto is refused (405)', gotoPost.status === 405, String(gotoPost.status))

console.log('logs + history + helper')

const logs = await call(routes, RESTART_API.logs)
check('logs is ok even with no log files', logs.json.ok === true)
check('logs reports no file yet', logs.json.exists === false, String(logs.json.exists))
check('logs still returns the directory listing', Array.isArray(logs.json.logFiles))

await mkdir(path.join(HOME, 'logs'), { recursive: true })
await writeFile(path.join(HOME, 'logs', 'remote.log'), 'hello from the log\n')
const selectedLog = await call(routes, RESTART_API.logs, { url: `${RESTART_API.logs}?which=remote.log` })
check('a named log in the plugin directory is selectable', selectedLog.json.file.endsWith('remote.log'))
check('...and its content is served', selectedLog.json.text.includes('hello from the log'))
const arbitraryLog = await call(routes, RESTART_API.logs, { url: `${RESTART_API.logs}?which=/etc/passwd` })
check('an arbitrary absolute path is refused', arbitraryLog.json.file === '', String(arbitraryLog.json.file))
check('...and no content leaks', arbitraryLog.json.text === '', arbitraryLog.json.text)

const history = await call(routes, RESTART_API.history)
check('history is ok', history.json.ok === true && Array.isArray(history.json.history))

// Regression: a listener on the fallback port that *looks* like a helper but
// belongs to nobody here must not be reported as the live restart helper.
{
  const { createServer } = await import('node:http')
  const alien = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        ok: true,
        helper: 'dsh-restart',
        phase: 'failed',
        oldPid: 12345,
        childPid: 12346,
        statusFile: '/tmp/somewhere-else/status.json',
        failure: { kind: 'exit', message: '来自另一个实例的失败' },
        fallbackPort: TEST_FALLBACK_PORT,
      }),
    )
  })
  await new Promise((resolve) => alien.listen(TEST_FALLBACK_PORT, '127.0.0.1', resolve))
  try {
    const contaminated = await call(routes, RESTART_API.status)
    check('a foreign helper on the fallback port is ignored', contaminated.json.helperAlive === false, JSON.stringify(contaminated.json.helper))
    check('...and its failure is not attributed to this host', contaminated.json.helper === null, JSON.stringify(contaminated.json.helper))
    const contaminatedHelper = await call(routes, RESTART_API.helper)
    check('the helper route ignores it too', contaminatedHelper.json.alive === false, JSON.stringify(contaminatedHelper.json.status))
  } finally {
    await new Promise((resolve) => alien.close(resolve))
  }
}

// Regression: the plugin home is shared by every DSH instance on the machine,
// so a *fresh* status.json with a *live* helper pid may describe a sibling
// instance's restart. Ownership (oldPid/childPid) decides, not freshness.
{
  await mkdir(HOME, { recursive: true })
  await writeFile(
    statusPath(),
    JSON.stringify({
      ok: true,
      helper: 'dsh-restart',
      helperPid: process.pid, // alive, so the freshness/liveness check passes
      phase: 'ready',
      oldPid: 999_001,
      childPid: 999_002,
      statusFile: statusPath(),
      fallbackPort: TEST_FALLBACK_PORT,
      startedAt: new Date().toISOString(),
    }),
  )
  const sibling = await call(routes, RESTART_API.status)
  check('a sibling instance\'s status.json is not claimed', sibling.json.helperAlive === false, JSON.stringify(sibling.json.helper))

  // ...while the same file naming THIS process is our own restart.
  await writeFile(
    statusPath(),
    JSON.stringify({
      ok: true,
      helper: 'dsh-restart',
      helperPid: process.pid,
      phase: 'waiting-ready',
      oldPid: process.pid,
      childPid: null,
      statusFile: statusPath(),
      fallbackPort: TEST_FALLBACK_PORT,
      startedAt: new Date().toISOString(),
    }),
  )
  const own = await call(routes, RESTART_API.status)
  check('...but our own restart in flight is claimed', own.json.helperAlive === true, JSON.stringify(own.json.helper))
  await rm(statusPath(), { force: true })
}

// The container entrypoint restarts the whole container, so the detached
// helper dies before it can write its final status. The new Host finishes that
// record when the page reports that its connection came back.
{
  const startedAt = new Date(Date.now() - 1_500).toISOString()
  await writeFile(
    statusPath(),
    JSON.stringify({
      ok: true,
      helper: 'dsh-restart',
      helperPid: 999_999_999,
      phase: 'waiting-ready',
      oldPid: 999_001,
      childPid: null,
      startedAt,
      elapsedMs: 0,
      readyAt: null,
      statusFile: statusPath(),
      fallbackPort: TEST_FALLBACK_PORT,
    }),
  )
  const connected = await call(routes, RESTART_API.connected, { method: 'POST' })
  const finished = JSON.parse(await readFile(statusPath(), 'utf8'))
  check('a reconnected page finishes a stale helper record', connected.status === 200 && connected.json.marked === true)
  check('...and the status is no longer waiting-ready', finished.phase === 'ready' && typeof finished.readyAt === 'string')
  await rm(statusPath(), { force: true })
}

// ...and a helper that *is* ours (same status file, and about this process) is shown.
{
  const { createServer } = await import('node:http')
  const ours = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        ok: true,
        helper: 'dsh-restart',
        phase: 'failed',
        attempt: 1,
        maxAttempts: 2,
        oldPid: process.pid,
        childPid: null,
        statusFile: statusPath(),
        failure: { kind: 'exit', message: '我们的失败' },
        fallbackPort: TEST_FALLBACK_PORT,
      }),
    )
  })
  await new Promise((resolve) => ours.listen(TEST_FALLBACK_PORT, '127.0.0.1', resolve))
  try {
    const attributed = await call(routes, RESTART_API.status)
    check('our own helper is reported', attributed.json.helperAlive === true, JSON.stringify(attributed.json.helper))
    check('...with its failure intact', attributed.json.helper?.failure?.message === '我们的失败')
  } finally {
    await new Promise((resolve) => ours.close(resolve))
  }
}

const helperRoute = await call(routes, RESTART_API.helper)
check('helper route is ok with nothing running', helperRoute.json.ok === true && helperRoute.json.alive === false)
check('helper route reports the console URL', helperRoute.json.consoleUrl === `http://127.0.0.1:${TEST_FALLBACK_PORT}`)

console.log('config')

const patched = await call(routes, RESTART_API.config, {
  method: 'POST',
  body: { bootTimeoutMs: 8_000, autoReload: false },
})
check('config patch succeeds', patched.status === 200 && patched.json.ok === true)
check('config patch applies', patched.json.config.bootTimeoutMs === 8_000)
check('config patch persists', (await loadConfig()).config.autoReload === false)

const clampedPatch = await call(routes, RESTART_API.config, { method: 'POST', body: { maxAttempts: 42 } })
check('config clamps out-of-range values', clampedPatch.json.config.maxAttempts === 5, String(clampedPatch.json.config.maxAttempts))

const badBody = await call(routes, RESTART_API.config, { method: 'POST', body: { x: 1 } })
check('unknown keys are ignored, not fatal', badBody.status === 200)

const reset = await call(routes, RESTART_API.config, { method: 'POST', body: { reset: true } })
check('config reset restores defaults', reset.json.config.bootTimeoutMs === 120_000, String(reset.json.config.bootTimeoutMs))

console.log('plugin wiring (webserver → current token URL)')

// `apply` is driven with a fake context here: this is the only place the host
// half's wiring to the token provider is exercised without restarting a host.
// DSH 0.2.3 no longer exposes connection.authenticatedUrl; the token plugin
// publishes its URL through the `webserver/entry-url` event instead.
{
  const makeFakeCtx = (registered) => {
    const listeners = new Map()
    return {
      webServer: {
        port: 4321,
        host: '127.0.0.1',
        getOrigin: () => 'http://127.0.0.1:4321',
        register: (route) => {
          registered.push(route)
          return () => {}
        },
      },
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      effect: (fn) => {
        fn()
        return () => {}
      },
      on: (event, callback) => {
        listeners.set(event, callback)
        return () => {}
      },
      emit: (event, ...args) => {
        const callback = listeners.get(event)
        if (callback === undefined) throw new Error('no listener for ' + event)
        callback(...args)
      },
    }
  }

  const fallbackRoutes = []
  const fallbackCtx = makeFakeCtx(fallbackRoutes)
  apply(fallbackCtx, { announceToAgent: false })
  const fallbackAuth = await call(fallbackRoutes, RESTART_API.auth)
  check(
    'without a token entry the plain origin is offered',
    fallbackAuth.json.authUrl === 'http://127.0.0.1:4321',
    fallbackAuth.json.authUrl,
  )

  const wiredRoutes = []
  const wiredCtx = makeFakeCtx(wiredRoutes)
  apply(wiredCtx, { announceToAgent: false })
  wiredCtx.emit('webserver/entry-url', 'http://127.0.0.1:4321', [
    { label: 'dsh web', url: 'http://127.0.0.1:4321/?token=WIRED', open: true },
  ])
  await new Promise((resolve) => setImmediate(resolve))

  const wiredAuth = await call(wiredRoutes, RESTART_API.auth)
  check(
    'apply caches the token URL published on webserver/entry-url',
    wiredAuth.json.authUrl === 'http://127.0.0.1:4321/?token=WIRED',
    wiredAuth.json.authUrl,
  )
  const wiredStatus = await call(wiredRoutes, RESTART_API.status)
  check('the token URL is also on local /status', wiredStatus.json.authUrl === 'http://127.0.0.1:4321/?token=WIRED')
  const wiredPublicStatus = await call(wiredRoutes, RESTART_API.status, { host: 'dsh.lessa.top', remote: '10.0.0.5' })
  check('the public status still omits it', wiredPublicStatus.json.authUrl === undefined)
}

await rm(HOME, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
