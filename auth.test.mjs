// auth.test.mjs — browser sign-in, session keeping and the model catalog.
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { VetraAuthPlugin, _internal } from "./index.mjs"

const BASE = "https://vetra.test/consumer/softwarews"
const APP = "https://vetra.test/consumer/softwarews/workspace/chats/new"
const SSO = _internal.loginUrl(BASE)
const WIA = "https://stscn.lenovo.com/adfs/ls/wia?SAMLRequest=fixture&RelayState=" + encodeURIComponent(BASE)
const FORMS = "https://stscn.lenovo.com/adfs/ls/?SAMLRequest=fixture&RelayState=" + encodeURIComponent(BASE)

const EPOCH = 1_800_000_000

function tokenFor(exp, itcode = "fixture") {
  return "fixture." + Buffer.from(JSON.stringify({ itCode: itcode, exp: EPOCH + exp })).toString("base64url") + ".signature"
}

// The fixture models one Chromium process: pages with their own localStorage,
// a cookie jar, and the CDP questions the plugin asks. spawn() starts a new
// process; an existing marker makes the plugin reuse it instead.
function fixture(t, { token = null, cookies = [], live = false, mode = "headless", pageUrl = APP, readyAt = 0, stopsAt = null, catalog = null, step = null, launcherExited = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "vetra-auth-test-"))
  const profile = join(directory, "browser-profile")
  const marker = join(profile, "cdp-port")
  const environment = { DATA_DIR: process.env.DATA_DIR, VETRA_BROWSER: process.env.VETRA_BROWSER }
  process.env.DATA_DIR = directory
  process.env.VETRA_BROWSER = process.execPath
  const state = {
    now: EPOCH * 1000,
    readyAt,
    stopsAt,
    token,
    cookies: [...cookies],
    pages: [],
    calls: [],
    children: [],
    signals: [],
    step,
    catalog,
  }
  state.pages = [{ id: "page", url: pageUrl, token }]
  state.setToken = (value, url = APP) => {
    state.token = value
    state.pages = [{ id: "page", url, token: value }]
  }
  state.setPage = (url, value = null) => {
    state.pages = [{ id: "page", url, token: value }]
  }
  if (live) {
    mkdirSync(profile, { recursive: true })
    writeFileSync(marker, "12345")
    writeFileSync(join(profile, "cdp-mode"), mode)
  }
  t.mock.method(Date, "now", () => state.now)
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay <= 750) queueMicrotask(() => { state.now += delay; callback(...args) })
    return 0
  })
  t.mock.method(childProcess, "spawn", (command, args) => {
    state.readyAt = readyAt
    state.stopsAt = null
    const child = Object.assign(new EventEmitter(), {
      pid: 4000 + state.children.length,
      exitCode: launcherExited ? 0 : null,
      signalCode: null,
      unref() {},
      kill(signal) { state.signals.push(signal); this.exitCode = 0; this.emit("exit", 0); return true },
    })
    state.children.push({ command, args, child })
    const url = args.at(-1)
    state.pages = [{ id: "page", url, token: state.token }]
    state.step?.(url, state.pages[0], state)
    return child
  })
  syncBuiltinESMExports()
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = String(input)
    if (url.endsWith("/json/version")) {
      const alive = state.now >= state.readyAt && (state.stopsAt === null || state.now < state.stopsAt)
      return alive ? Response.json({ webSocketDebuggerUrl: "ws://browser.test/browser" }) : Response.json({}, { status: 503 })
    }
    if (url.endsWith("/json/list")) {
      return Response.json(state.pages.map((page) => ({ type: "page", id: page.id, url: page.url, webSocketDebuggerUrl: "ws://browser.test/" + page.id })))
    }
    if (url.endsWith("/api/models")) {
      if (!state.catalog) return new Response("not found", { status: 404 })
      return Response.json({ models: state.catalog })
    }
    throw new Error("Unexpected fetch: " + url)
  })
  const originalWebSocket = globalThis.WebSocket
  globalThis.WebSocket = class {
    constructor(url) { this.url = String(url); queueMicrotask(() => this.onopen?.()) }
    send(raw) {
      const message = JSON.parse(raw)
      state.calls.push(message)
      const page = state.pages.find((entry) => this.url.endsWith("/" + entry.id))
      let result = {}
      if (message.method === "Runtime.evaluate") {
        const expression = String(message.params?.expression ?? "")
        if (expression.includes("localStorage.getItem")) result = { result: { value: page ? page.token : null } }
        else if (expression === "location.href") result = { result: { value: page ? page.url : "" } }
        else if (expression.includes("availWidth")) result = { result: { value: "[1440,900]" } }
      } else if (message.method === "Page.navigate") {
        if (page) {
          page.url = message.params.url
          state.step?.(page.url, page, state)
        }
      } else if (message.method === "Browser.getWindowForTarget") {
        result = { windowId: 1, bounds: { left: 0, top: 0, width: 1000, height: 800, windowState: "normal" } }
      } else if (message.method === "Browser.close") {
        state.readyAt = Infinity
        for (const { child } of state.children) { child.exitCode = 0; child.emit("exit", 0) }
      } else if (message.method === "Storage.getCookies") {
        result = { cookies: state.cookies }
      } else if (message.method === "Storage.setCookies") {
        state.cookies = message.params.cookies
      } else if (message.method === "Target.createTarget") {
        const targetId = "tab-" + state.pages.length
        const page = { id: targetId, url: message.params.url, token: null }
        state.pages.push(page)
        state.step?.(page.url, page, state)
        result = { targetId }
      } else if (message.method === "Target.closeTarget") {
        state.pages = state.pages.filter((entry) => entry.id !== message.params.targetId)
      }
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }))
    }
    close() {}
  }
  t.after(() => {
    globalThis.WebSocket = originalWebSocket
    t.mock.restoreAll()
    syncBuiltinESMExports()
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(directory, { recursive: true, force: true })
  })
  return { directory, profile, marker, state }
}

function navigateCalls(state) {
  return state.calls.filter((call) => call.method === "Page.navigate").map((call) => call.params.url)
}

test("the sign-in entry is the website's own SSO route and returns to the app root", () => {
  assert.equal(SSO, BASE + "/sso/adfs/login?redirect_uri=" + encodeURIComponent(BASE))
  assert.equal(_internal.formsUrl(WIA), FORMS)
  assert.equal(_internal.isSignInPage(SSO), true)
  assert.equal(_internal.isSignInPage(WIA), true)
  assert.equal(_internal.isSignInPage(APP), false)
})

test("an explicit sign-in opens the SSO entry, then hands its cookies to a hidden keeper", async (t) => {
  const oldToken = tokenFor(60)
  const newToken = tokenFor(7200)
  const fixtureState = fixture(t, { token: null, cookies: [{ name: "MSISAuth", domain: "stscn.lenovo.com", path: "/" }] })
  const { state } = fixtureState
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const login = await plugin.auth.methods[0].authorize()
  assert.equal(state.children.length, 1)
  assert.ok(state.children[0].args.includes("--new-window"))
  assert.ok(!state.children[0].args.includes("--headless=new"))
  assert.equal(state.children[0].args.at(-1), SSO)

  state.setToken(newToken, APP)
  const result = await login.callback()
  assert.equal(result.type, "success")
  assert.equal(result.access, newToken)
  assert.equal(state.children.length, 2)
  assert.ok(state.children[1].args.includes("--headless=new"))
  assert.equal(state.children[1].args.at(-1), "about:blank")
  assert.deepEqual(state.cookies.map((cookie) => cookie.name), ["MSISAuth"])
  assert.ok(state.calls.some((call) => call.method === "Storage.setCookies"))
  assert.ok(state.calls.some((call) => call.method === "Browser.close"))
  assert.ok(existsSync(fixtureState.marker))
})

test("the keeper waits for the sign-in window to release the profile, then starts hidden", async (t) => {
  const cookies = [{ name: "MSISAuth", domain: "stscn.lenovo.com", path: "/" }]
  const { state } = fixture(t, { live: true, mode: "visible", token: tokenFor(7200), cookies, stopsAt: EPOCH * 1000 + 800 })
  const started = await _internal.startKeeper(BASE, cookies)
  assert.equal(started, true)
  assert.equal(state.children.length, 1, "the visible window is never taken for the keeper")
  assert.ok(state.children[0].args.includes("--headless=new"))
  assert.equal(state.children[0].args.at(-1), "about:blank")
})

test("a keeper that never exposes its debug port is not reported as started", async (t) => {
  const cookies = [{ name: "MSISAuth", domain: "stscn.lenovo.com", path: "/" }]
  const { state } = fixture(t, { readyAt: Infinity, cookies })
  const started = await _internal.startKeeper(BASE, cookies)
  assert.equal(started, false)
  assert.ok(state.children.length >= 1)
  assert.ok(state.children.every(({ args }) => args.includes("--headless=new")), "only hidden launches are tried")
})

test("a visible sign-in window keeps its page when the login is not finished", async (t) => {
  const { state } = fixture(t, { token: null })
  const session = await _internal.openBrowserLogin(BASE)
  await assert.rejects(session.waitForToken(1000), /窗口已保留/)
  assert.equal(state.children.length, 1)
  assert.ok(!state.calls.some((call) => call.method === "Browser.close"))
  assert.deepEqual(navigateCalls(state), [], "the SSO entry opened by the launcher is never re-navigated")
})

test("a deferred integrated-auth page falls back to the ADFS password form", async (t) => {
  const { state } = fixture(t, { token: null, live: true, mode: "visible", pageUrl: WIA })
  const session = await _internal.openBrowserLogin(BASE)
  await assert.rejects(session.waitForToken(8000), /窗口已保留/)
  assert.deepEqual(navigateCalls(state), [FORMS])
  await session.close()
})

test("a silent renewal reads the app first, drives the SSO entry and keeps its browser", async (t) => {
  const oldToken = tokenFor(60)
  const newToken = tokenFor(7200)
  const { marker, state } = fixture(t, {
    token: oldToken,
    step(url, page) {
      if (url === SSO) {
        page.url = APP + "?token=" + newToken
        page.token = newToken
      }
    },
  })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const renewed = await plugin.auth.refresh({ type: "oauth", access: oldToken })
  assert.equal(renewed.access, newToken)
  assert.equal(state.children.length, 1)
  assert.ok(state.children[0].args.includes("--headless=new"))
  assert.equal(state.children[0].args.at(-1), BASE + "/")
  assert.deepEqual(navigateCalls(state), [SSO], "renewal drives the website's SSO entry")
  assert.ok(!state.calls.some((call) => call.method === "Browser.close"), "the renewal keeps its session browser")
  assert.ok(existsSync(marker))
})

test("a still-valid token in the profile ends the renewal without a sign-in", async (t) => {
  const oldToken = tokenFor(60)
  const storedToken = tokenFor(7200)
  const { state } = fixture(t, { token: storedToken })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  assert.equal((await plugin.auth.refresh({ type: "oauth", access: oldToken })).access, storedToken)
  assert.equal(state.children[0].args.at(-1), BASE + "/")
  assert.deepEqual(navigateCalls(state), [])
})

test("a renewal reuses the hidden keeper from its /login screen instead of dead-ending", async (t) => {
  const oldToken = tokenFor(60)
  const newToken = tokenFor(7200)
  const { state } = fixture(t, {
    live: true,
    pageUrl: BASE + "/login",
    token: null,
    step(url, page) {
      if (url === SSO) {
        page.url = APP + "?token=" + newToken
        page.token = newToken
      }
    },
  })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const renewed = await plugin.auth.refresh({ type: "oauth", access: oldToken })
  assert.equal(renewed.access, newToken)
  assert.equal(state.children.length, 0, "the live keeper is reused")
  assert.deepEqual(navigateCalls(state), [SSO])
  assert.ok(!state.calls.some((call) => call.method === "Browser.close"))
})

test("a keeper token that already differs from the host token is used without a new sign-in", async (t) => {
  const oldToken = tokenFor(60)
  const keeperToken = tokenFor(7200)
  const { state } = fixture(t, { live: true, pageUrl: APP, token: keeperToken })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  assert.equal((await plugin.auth.refresh({ type: "oauth", access: oldToken })).access, keeperToken)
  assert.equal(state.children.length, 0)
  assert.deepEqual(navigateCalls(state), [])
})

test("a dead session signs the account out so the host offers sign-in again", async (t) => {
  const oldToken = tokenFor(60)
  const { state } = fixture(t, { live: true, pageUrl: WIA, token: null })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  await assert.rejects(plugin.auth.refresh({ type: "oauth", access: oldToken }), (error) => error.signIn === "expired")
  assert.ok(state.calls.some((call) => call.method === "Browser.close"), "the dead keeper frees the profile")
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: oldToken }))
  assert.equal(usage.signIn, "expired")
})

test("a launcher that cannot expose its debug port is reported, not retried forever", async (t) => {
  const { state } = fixture(t, { readyAt: Infinity })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  await assert.rejects(plugin.auth.refresh({ type: "oauth", access: tokenFor(60) }), /静默续期无法连接/)
  assert.equal(state.children.length, 1)
  assert.ok(state.children[0].args.includes("--headless=new"))
  assert.ok(!state.calls.some((call) => call.method === "Browser.close"))
})

test("concurrent callbacks share one renewal browser", async (t) => {
  const oldToken = tokenFor(60)
  const newToken = tokenFor(7200)
  const { state } = fixture(t, {
    token: oldToken,
    step(url, page) {
      if (url === SSO) {
        page.url = APP
        page.token = newToken
      }
    },
  })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const auth = { type: "oauth", access: oldToken }
  const results = await Promise.all([plugin.auth.refresh(auth), plugin.auth.refresh(auth), plugin.auth.usage(async () => auth)])
  assert.equal(results[0].access, newToken)
  assert.equal(results[1].access, newToken)
  assert.equal(results[2].error, undefined)
  assert.equal(state.children.length, 1)
})

test("missing credentials never launch a browser", async (t) => {
  const { state } = fixture(t)
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  await assert.rejects(plugin.auth.refresh({}), (error) => error.signIn === "expired")
  assert.equal((await plugin.auth.usage(async () => ({}))).signIn, "expired")
  const client = await plugin.auth.loader(async () => ({}))
  const response = await client.fetch(BASE + "/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(state.children.length, 0)
})

test("the hidden keeper renews in a second tab and leaves its own page alone", async (t) => {
  const oldToken = tokenFor(60)
  const newToken = tokenFor(7200)
  const { state } = fixture(t, {
    live: true,
    pageUrl: APP,
    token: oldToken,
    step(url, page) {
      if (url === SSO) {
        page.url = APP
        page.token = newToken
      }
    },
  })
  assert.equal(await _internal.warmKeeper(BASE), true)
  assert.equal(state.pages.length, 1, "the renewal tab is closed again")
  assert.equal(state.pages[0].url, APP)
  assert.equal(state.pages[0].token, oldToken, "the keeper's own page is untouched")
  assert.ok(state.calls.some((call) => call.method === "Target.createTarget"))
  assert.ok(state.calls.some((call) => call.method === "Target.closeTarget"))
  assert.equal(state.children.length, 0)
})

test("the provider catalog mirrors /api/models, including its reasoning menu", async (t) => {
  const catalog = [
    { name: "gpt-5.5", model: "gpt-5.5-dev", display_name: "GPT-5.5", supports_thinking: true, supports_reasoning_effort: false },
    { name: "gpt-5.4", model: "gpt-5.4-dev", display_name: "GPT-5.4", supports_thinking: true, supports_reasoning_effort: true },
    { name: "small-model", model: "small-model-dev", display_name: "Small Model", supports_thinking: false, supports_reasoning_effort: false },
  ]
  const { state } = fixture(t, { catalog })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const models = await plugin.provider.models({ models: {} })
  assert.deepEqual(Object.keys(models), ["gpt-5.5", "gpt-5.4", "small-model"])
  assert.equal(models["gpt-5.5"].name, "GPT-5.5")
  assert.equal(models["gpt-5.5"].limit.context, 1_050_000)
  assert.deepEqual(Object.keys(models["gpt-5.5"].variants), [], "the website offers no reasoning menu here")
  assert.deepEqual(Object.keys(models["gpt-5.4"].variants), ["minimal", "low", "medium", "high"])
  assert.equal(models["small-model"].reasoning, false)
  assert.equal(models["small-model"].limit.context, 400_000)
  const client = await plugin.auth.loader(async () => ({ access: tokenFor(7200) }))
  const listed = await (await client.fetch(BASE + "/v1/models")).json()
  assert.deepEqual(listed.data.map((model) => model.id), ["gpt-5.5", "gpt-5.4", "small-model"])
  assert.equal(state.children.length, 0, "listing models needs no browser")
})

test("a failed catalog keeps the last good list and falls back to the built-in seeds", async (t) => {
  const catalog = [{ name: "gpt-5.5", model: "gpt-5.5-dev", display_name: "GPT-5.5", supports_thinking: true, supports_reasoning_effort: false }]
  const { state } = fixture(t, { catalog })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const provider = { models: { "gpt-5.5": { id: "gpt-5.5" } } }
  assert.deepEqual(Object.keys(await plugin.provider.models(provider)), ["gpt-5.5"])
  state.catalog = null
  assert.deepEqual(Object.keys(await plugin.provider.models(provider)), ["gpt-5.5"], "the cached catalog survives a failed refresh")
  const empty = await VetraAuthPlugin({}, { base: "https://other.vetra.test/consumer/softwarews" })
  const seeds = await empty.provider.models({})
  assert.deepEqual(Object.keys(seeds).sort(), ["gpt-5-mini", "gpt-5.4", "gpt-5.4-mini", "gpt-5.5"])
})

test("model resolution prefers the live catalog and folds unknown effort names", () => {
  const catalog = ["gpt-5.5", "gpt-5.4", "small-model"]
  assert.equal(_internal.resolveModel("small-model", "gpt-5.5", catalog), "small-model")
  assert.equal(_internal.resolveModel("vetra/gpt-5.4", "gpt-5.5", catalog), "gpt-5.4")
  assert.equal(_internal.resolveModel("claude-sonnet-4", "gpt-5.5", catalog), "gpt-5.5")
  assert.equal(_internal.resolveModel("", "gpt-5.5", catalog), "gpt-5.5")
  assert.equal(_internal.effortOf(undefined), "medium")
  assert.equal(_internal.effortOf("max"), "high")
  assert.equal(_internal.effortOf("xhigh"), "high")
  assert.equal(_internal.effortOf("none"), "minimal")
  assert.equal(_internal.effortOf("low"), "low")
})

test("web sign-in is the only method and refuses API-key credentials", async (t) => {
  const { state } = fixture(t)
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  assert.deepEqual(plugin.auth.methods.map((method) => method.type), ["oauth"])
  assert.equal(plugin.auth.methods[0].label, "网页登录")
  const usage = await plugin.auth.usage(async () => ({ type: "api", key: "fixture-key" }))
  assert.equal(usage.signIn, "expired")
  assert.equal(state.children.length, 0)
})
