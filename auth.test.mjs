// auth.test.mjs — browser sign-in, the expired-token path and the model catalog.
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
// and the CDP questions the plugin asks. spawn() starts a new process; an
// existing marker makes the plugin reuse it instead.
function fixture(t, { token = null, live = false, mode = "visible", pageUrl = APP, readyAt = 0, catalog = null } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "vetra-auth-test-"))
  const profile = join(directory, "browser-profile")
  const marker = join(profile, "cdp-port")
  const environment = { DATA_DIR: process.env.DATA_DIR, VETRA_BROWSER: process.env.VETRA_BROWSER }
  process.env.DATA_DIR = directory
  process.env.VETRA_BROWSER = process.execPath
  const state = {
    now: EPOCH * 1000,
    readyAt,
    token,
    pages: [{ id: "page", url: pageUrl, token }],
    calls: [],
    children: [],
    signals: [],
    catalog,
  }
  state.setToken = (value, url = APP) => {
    state.token = value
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
    const child = Object.assign(new EventEmitter(), {
      pid: 4000 + state.children.length,
      exitCode: null,
      signalCode: null,
      unref() {},
      kill(signal) { state.signals.push(signal); this.exitCode = 0; this.emit("exit", 0); return true },
    })
    state.children.push({ command, args, child })
    state.pages = [{ id: "page", url: args.at(-1), token: state.token }]
    return child
  })
  syncBuiltinESMExports()
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = String(input)
    if (url.endsWith("/json/version")) {
      const alive = state.now >= state.readyAt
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
        if (page) page.url = message.params.url
      } else if (message.method === "Browser.getWindowForTarget") {
        result = { windowId: 1, bounds: { left: 0, top: 0, width: 1000, height: 800, windowState: "normal" } }
      } else if (message.method === "Browser.close") {
        state.readyAt = Infinity
        for (const { child } of state.children) { child.exitCode = 0; child.emit("exit", 0) }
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

test("an explicit sign-in opens the SSO entry in its own window and closes it once the token is there", async (t) => {
  const newToken = tokenFor(7200)
  const fixtureState = fixture(t, { token: null })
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
  assert.equal(state.children.length, 1, "the sign-in window is the only browser")
  assert.deepEqual(navigateCalls(state), [], "the SSO entry opened by the launcher is never re-navigated")
  assert.ok(state.calls.some((call) => call.method === "Browser.close"))
  assert.ok(!existsSync(fixtureState.marker), "the closed window leaves no marker behind")
})

test("a sign-in window left open is reused instead of started again", async (t) => {
  const { state } = fixture(t, { live: true, pageUrl: APP, token: tokenFor(7200) })
  const session = await _internal.openBrowserLogin(BASE)
  assert.equal(state.children.length, 0, "the open window is reused")
  assert.ok(state.calls.some((call) => call.method === "Page.bringToFront"))
  const creds = await session.waitForToken(1000)
  assert.equal(creds.token, tokenFor(7200))
})

test("a visible sign-in window keeps its page when the login is not finished", async (t) => {
  const { state } = fixture(t, { token: null })
  const session = await _internal.openBrowserLogin(BASE)
  await assert.rejects(session.waitForToken(1000), /窗口已保留/)
  assert.equal(state.children.length, 1)
  assert.ok(!state.calls.some((call) => call.method === "Browser.close"), "an unfinished sign-in is not closed behind the user")
  assert.deepEqual(navigateCalls(state), [], "the SSO entry opened by the launcher is never re-navigated")
})

test("a deferred integrated-auth page falls back to the ADFS password form", async (t) => {
  const { state } = fixture(t, { token: null, live: true, pageUrl: WIA })
  const session = await _internal.openBrowserLogin(BASE)
  await assert.rejects(session.waitForToken(8000), /窗口已保留/)
  assert.deepEqual(navigateCalls(state), [FORMS])
  await session.close()
})

test("a hidden keep-alive browser from an older release is closed before the sign-in window opens", async (t) => {
  const { state } = fixture(t, { live: true, mode: "headless", token: tokenFor(7200) })
  const session = await _internal.openBrowserLogin(BASE)
  assert.equal(state.children.length, 1)
  assert.ok(state.children[0].args.includes("--new-window"))
  assert.ok(state.calls.some((call) => call.method === "Browser.close"))
  await session.close()
})

test("an expired token is reported for sign-in instead of renewed in the background", async (t) => {
  const oldToken = tokenFor(5)
  const { state } = fixture(t, { token: oldToken })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  assert.equal(plugin.auth.refresh, undefined, "nothing renews a token behind the user's back")
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: oldToken }))
  assert.equal(usage.signIn, "expired")
  assert.match(usage.error, /重新登录/)
  const client = await plugin.auth.loader(async () => ({ type: "oauth", access: oldToken }))
  const response = await client.fetch(BASE + "/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired")
  assert.match((await response.json()).error.message, /重新登录/)
  assert.equal(state.children.length, 0, "an expired token opens no browser")
})

test("a live token is used as it is, without a browser", async (t) => {
  const token = tokenFor(7200)
  const { state } = fixture(t, { token })
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: token }))
  assert.equal(usage.signIn, undefined)
  assert.equal(usage.user, "fixture")
  assert.equal(usage.windows.length, 1)
  const client = await plugin.auth.loader(async () => ({ type: "oauth", access: token }))
  const listed = await (await client.fetch(BASE + "/v1/models")).json()
  assert.deepEqual(listed.data.map((model) => model.id).sort(), ["gpt-5-mini", "gpt-5.4", "gpt-5.4-mini", "gpt-5.5"])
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
  assert.equal(state.children.length, 0, "listing models needs no browser")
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

test("missing credentials never launch a browser", async (t) => {
  const { state } = fixture(t)
  const plugin = await VetraAuthPlugin({}, { base: BASE })
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: tokenFor(0) }))
  assert.equal(usage.signIn, "expired")
  assert.match(usage.error, /重新登录/)
  const client = await plugin.auth.loader(async () => ({}))
  const response = await client.fetch(BASE + "/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(state.children.length, 0)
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
