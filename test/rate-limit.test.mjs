import test from "node:test"
import assert from "node:assert/strict"
import { DuMatePlugin } from "../index.mjs"

const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
let fixtureNumber = 0
function saveEnv(values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  return () => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value }
}
async function withGateway(run, { fallback = "", device = "", accountId = "offline-account" } = {}) {
  const restoreEnv = saveEnv({ DUMATE_MIN_INTERVAL_MS: "0", DUMATE_DEVICE_ID: device, DUMATE_FALLBACK_MODELS: fallback })
  const originalFetch = globalThis.fetch
  const calls = { tokens: 0, chats: [] }
  const auth = { type: "oauth", accountId, name: "offline-name", cookies: [{ name: "bce-sessionid", value: `FAKE-OFFLINE-${++fixtureNumber}`, domain: ".baidu.com" }] }
  let chat = async () => Response.json({ choices: [{ message: { content: "OK" } }] })
  globalThis.fetch = async (url, init) => {
    assert.equal(init.redirect, "error")
    if (String(url).includes("/api/dumate/app/token/get")) {
      calls.tokens++
      return Response.json({ code: 0, result: { token: `FAKE-TOKEN-${calls.tokens}`, expired_at: new Date(Date.now() + 3600000).toISOString() } })
    }
    assert.equal(String(url), CHAT_URL)
    calls.chats.push({ ...init, headers: new Headers(init.headers), body: JSON.parse(init.body) })
    return chat(calls.chats.at(-1), calls.chats.length)
  }
  try {
    const hooks = await DuMatePlugin()
    const loader = await hooks.auth.loader(async () => auth)
    const send = (model = "primary", init = {}) => loader.fetch(CHAT_URL, { method: "POST", body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] }), ...init })
    await run({ loader, send, calls, auth, setChat: fn => { chat = fn } })
  } finally { globalThis.fetch = originalFetch; restoreEnv() }
}

test("429 cooldown blocks repeat requests locally and leaves other models available", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    setChat(({ body }) => body.model === "primary" ? Response.json({ error: { message: "upstream quota", code: "user_rate_limit_exceeded" } }, { status: 429, headers: { "Guard-Retry-After-Ms": "1501" } }) : Response.json({ ok: true }))
    const first = await send()
    assert.equal(first.status, 429)
    assert.equal(first.headers.get("Retry-After"), "2")
    assert.match((await first.json()).error.message, /primary.*upstream quota/)
    const second = await send()
    assert.equal(second.status, 429)
    assert.match((await second.json()).error.message, /primary/)
    assert.equal(calls.chats.length, 1)
    assert.equal(calls.tokens, 1)
    assert.equal((await send("other")).status, 200)
    assert.equal(calls.chats.length, 2)
  })
})

const rate = () => import("../rate-limit.mjs")
function deferred() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

test("model and fallback helpers preserve nested API model names and body fields", async () => {
  const { bareModelName, extractModelFromBody, replaceModelInBody, parseFallbackModels } = await rate()
  assert.equal(bareModelName(" dumate/glm-54 "), "glm-54")
  assert.equal(bareModelName("dm-auto-model/text.L0"), "dm-auto-model/text.L0")
  assert.equal(bareModelName(""), "")
  assert.equal(extractModelFromBody('{"model":"dm-auto-model/text.L0"}'), "dm-auto-model/text.L0")
  for (const body of ["bad json", "null", "{}", '{"model":5}']) assert.equal(extractModelFromBody(body), "")
  assert.deepEqual(JSON.parse(replaceModelInBody('{"model":"old","messages":[1],"stream":true}', "new")), { model: "new", messages: [1], stream: true })
  assert.equal(replaceModelInBody("invalid", "new"), "invalid")
  assert.deepEqual(parseFallbackModels({}), [])
  assert.deepEqual(parseFallbackModels({ DUMATE_FALLBACK_MODELS: " , dumate/glm-54, ,dm-auto-model/text.L0, " }), ["dumate/glm-54", "dm-auto-model/text.L0"])
})

test("retry delay takes the largest valid header and rounds milliseconds upward", async () => {
  const { extractRetryAfterSeconds } = await rate()
  assert.equal(extractRetryAfterSeconds(new Headers({ "Retry-After": "2", "Guard-Retry-After-Ms": "2001", "Retry-After-Ms": "3500", "x-vendor-retry-after-ms": "4001" })), 5)
  assert.equal(extractRetryAfterSeconds(new Headers({ "Retry-After": "10", "Retry-After-Ms": "1000" })), 10)
  assert.equal(extractRetryAfterSeconds(new Headers({ "Retry-After": "invalid", "Retry-After-Ms": "-5", "x-foo-retry-after-ms": "Infinity" })), 0)
  assert.equal(extractRetryAfterSeconds(new Headers()), 0)
})

test("429 rewrite retains metadata, strips stale entity headers and is idempotent", async () => {
  const { rewriteRateLimit429 } = await rate()
  const original = { error: { message: "original quota message", code: "user_rate_limit_exceeded", type: "quota", detail: "keep me" }, request_id: "synthetic" }
  const first = await rewriteRateLimit429(Response.json(original, { status: 429, headers: { "Guard-Retry-After-Ms": "1501", "content-length": "999", "content-encoding": "gzip" } }), "dumate/glm-54")
  assert.equal(first.status, 429)
  assert.equal(first.headers.get("Retry-After"), "2")
  assert.equal(first.headers.get("content-length"), null)
  assert.equal(first.headers.get("content-encoding"), null)
  const body = await first.clone().json()
  assert.match(body.error.message, /glm-54.*original quota message/)
  assert.equal(body.error.code, original.error.code)
  assert.equal(body.error.detail, "keep me")
  assert.equal(body.request_id, "synthetic")
  const second = await rewriteRateLimit429(first, "dumate/GLM-54")
  assert.deepEqual(await second.json(), body)
  const plain = await rewriteRateLimit429(new Response("plain quota", { status: 429 }), "dumate/glm-54", { retryAfterSecs: 7 })
  assert.equal(plain.status, 429)
  assert.equal(plain.headers.get("Retry-After"), "7")
  assert.match(plain.headers.get("content-type"), /application\/json/)
  assert.match((await plain.json()).error.message, /glm-54.*plain quota/)
  for (const field of ["msg", "detail"]) {
    const rewritten = await rewriteRateLimit429(Response.json({ [field]: "upstream text" }, { status: 429 }), "primary")
    assert.match((await rewritten.json()).error.message, /primary.*upstream text/)
  }
})

test("guard scopes cooldown by account and bare model, never shortens it, and expires", async () => {
  const { createRateGuard } = await rate()
  let clock = 1000
  const guard = createRateGuard({ minIntervalMs: 0, now: () => clock })
  guard.record429("account-a", "dumate/primary", 10)
  assert.equal(guard.getCooldownRemainingMs("account-a", "primary"), 15000)
  assert.equal(guard.getCooldownRemainingMs("account-b", "primary"), 0)
  assert.equal(guard.getCooldownRemainingMs("account-a", "other"), 0)
  guard.record429("account-a", "primary", 1)
  assert.equal(guard.getCooldownRemainingMs("account-a", "primary"), 15000)
  const local = guard.buildLocal429Response("dumate/primary", 1001)
  assert.equal(local.status, 429)
  assert.equal(local.headers.get("Retry-After"), "2")
  assert.match((await local.json()).error.message, /primary/)
  clock += 15001
  assert.equal(guard.getCooldownRemainingMs("account-a", "primary"), 0)
  guard.record429("account-a", "primary", 0)
  assert.equal(guard.getCooldownRemainingMs("account-a", "primary"), 65000)
})

test("guard serializes same-key work, paces it, and lets unrelated keys run", async () => {
  const { createRateGuard } = await rate()
  let clock = 100
  const waits = [], starts = [], firstStarted = deferred(), release = deferred()
  const guard = createRateGuard({ minIntervalMs: 40, now: () => clock, sleep: async ms => { waits.push(ms); clock += ms } })
  const first = guard.enqueue("account", "dumate/model", async () => { starts.push(clock); firstStarted.resolve(); await release.promise; return "first" })
  await firstStarted.promise
  const second = guard.enqueue("account", "model", async () => { starts.push(clock); return "second" })
  assert.equal(await guard.enqueue("account", "other", async () => "other"), "other")
  assert.equal(await guard.enqueue("another-account", "model", async () => "another"), "another")
  assert.equal(starts.length, 1)
  release.resolve()
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"])
  assert.ok(starts[1] - starts[0] >= 40)
  assert.deepEqual(waits, [40])
  await assert.rejects(guard.enqueue("account", "model", async () => { throw new Error("synthetic failure") }), /synthetic failure/)
  assert.equal(await guard.enqueue("account", "model", async () => "released"), "released")
})

test("guard defaults to 3000ms, accepts explicit zero and rejects invalid env intervals", async () => {
  const { createRateGuard } = await rate()
  for (const [envValue, expected] of [[undefined, 3000], ["invalid", 3000], ["-1", 3000], ["0", 0], ["25", 25]]) {
    const restoreEnv = saveEnv({ DUMATE_MIN_INTERVAL_MS: envValue ?? "" })
    if (envValue === undefined) delete process.env.DUMATE_MIN_INTERVAL_MS
    try {
      let clock = 10000
      const waits = []
      const guard = createRateGuard({ now: () => clock, sleep: async ms => { waits.push(ms); clock += ms } })
      await guard.enqueue("a", "m", async () => {})
      await guard.enqueue("a", "m", async () => {})
      assert.deepEqual(waits, expected ? [expected] : [])
    } finally { restoreEnv() }
  }
})

test("requests already queued before a 429 recheck cooldown without touching upstream", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    const started = deferred(), release = deferred()
    setChat(async () => { started.resolve(); await release.promise; return Response.json({ error: { message: "quota" } }, { status: 429, headers: { "Retry-After": "30" } }) })
    const first = send()
    await started.promise
    const second = send()
    await new Promise(resolve => setImmediate(resolve))
    release.resolve()
    const results = await Promise.all([first, second])
    assert.deepEqual(results.map(res => res.status), [429, 429])
    assert.equal(calls.chats.length, 1)
    assert.equal(calls.tokens, 1)
  })
})

test("fallback sends one available backup and preserves primary cooldown", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    setChat(({ body }) => body.model === "primary" ? Response.json({ error: { message: "quota" } }, { status: 429, headers: { "Retry-After": "60" } }) : Response.json({ model: body.model }))
    assert.equal((await send()).status, 200)
    assert.deepEqual(calls.chats.map(call => call.body.model), ["primary", "backup"])
    assert.equal((await send()).status, 200)
    assert.deepEqual(calls.chats.map(call => call.body.model), ["primary", "backup", "backup"])
    assert.deepEqual(calls.chats[1].body.messages, [{ role: "user", content: "hello" }])
  }, { fallback: "dumate/primary, dumate/backup, third" })
})

test("fallback stops after one backup and skips candidates already cooling down", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    setChat(() => Response.json({ error: { message: "quota" } }, { status: 429, headers: { "Retry-After": "60" } }))
    assert.equal((await send()).status, 429)
    assert.deepEqual(calls.chats.map(call => call.body.model), ["primary", "backup"])
    setChat(({ body }) => Response.json({ model: body.model }))
    assert.equal((await send()).status, 200)
    assert.deepEqual(calls.chats.map(call => call.body.model), ["primary", "backup", "third"])
  }, { fallback: "primary, backup, third" })
})

test("401 refreshes token once and uses fresh request identifiers", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    setChat((_, count) => count === 1 ? new Response("expired", { status: 401 }) : Response.json({ ok: true }))
    const response = await send()
    assert.equal(response.status, 200)
    assert.equal(calls.tokens, 2)
    assert.deepEqual(calls.chats.map(call => call.headers.get("authorization")), ["Bearer FAKE-TOKEN-1", "Bearer FAKE-TOKEN-2"])
    assert.notEqual(calls.chats[0].headers.get("x-dumate-request-id"), calls.chats[1].headers.get("x-dumate-request-id"))
    assert.notEqual(calls.chats[0].headers.get("traceparent"), calls.chats[1].headers.get("traceparent"))
  })
})

test("two 401s return sign-in expiration without another refresh", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    setChat(() => new Response("expired", { status: 401 }))
    const response = await send()
    assert.equal(response.status, 401)
    assert.equal(response.headers.get("X-Magpie-Sign-In"), "expired")
    assert.equal(calls.tokens, 2)
    assert.equal(calls.chats.length, 2)
  })
})

test("a logical request shares its single 401 refresh budget across fallback", async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    setChat((_, count) => count === 2 ? Response.json({ error: { message: "quota" } }, { status: 429 }) : new Response("expired", { status: 401 }))
    const response = await send()
    assert.equal(response.status, 401)
    assert.equal(response.headers.get("X-Magpie-Sign-In"), "expired")
    assert.equal(calls.tokens, 2)
    assert.deepEqual(calls.chats.map(call => call.body.model), ["primary", "primary", "backup"])
  }, { fallback: "backup, third" })
})

test("desktop headers replace spoofed owned values and generate valid trace context", async () => {
  const device = `1|offline-device.${"a".repeat(32)}`
  await withGateway(async ({ send, calls }) => {
    const spoofed = Object.fromEntries(["authorization", "x-api-key", "x-goog-api-key", "host", "content-length", "content-encoding", "user-agent", "cookie", "x-dumate-prd-source", "x-dumate-account-id", "x-appbuilder-dumate-account-id", "x-dumate-device-id", "x-dumate-request-id", "baggage", "traceparent"].map(key => [key, "spoofed"]))
    assert.equal((await send("dm-auto-model/text.L0", { headers: { ...spoofed, "x-custom": "retained" } })).status, 200)
    const headers = calls.chats[0].headers
    assert.equal(calls.chats[0].body.model, "dm-auto-model/text.L0")
    assert.equal(headers.get("authorization"), "Bearer FAKE-TOKEN-1")
    for (const name of ["x-api-key", "x-goog-api-key", "host", "content-length", "content-encoding", "cookie"]) assert.equal(headers.get(name), null, name)
    assert.equal(headers.get("user-agent"), "Go-http-client/1.1 ai-sdk/provider-utils/3.0.20 runtime/bun/1.3.14 DumateApp/1.0.100.585")
    assert.equal(headers.get("content-type"), "application/json")
    assert.equal(headers.get("x-dumate-prd-source"), "personal")
    assert.equal(headers.get("x-dumate-account-id"), "offline-account")
    assert.equal(headers.get("x-appbuilder-dumate-account-id"), "offline-account")
    assert.equal(headers.get("x-dumate-device-id"), device)
    const requestId = headers.get("x-dumate-request-id")
    assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(headers.get("baggage"), `dumate.request_id=${requestId},dumate.uid=offline-account`)
    assert.match(headers.get("traceparent"), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    assert.equal(headers.get("x-custom"), "retained")
  }, { device })
})

test("missing account and device never forward spoofed identifying headers", async () => {
  await withGateway(async ({ send, calls }) => {
    await send("primary", { headers: { "x-dumate-account-id": "spoofed", "x-appbuilder-dumate-account-id": "spoofed", "x-dumate-device-id": "spoofed", baggage: "dumate.uid=spoofed" } })
    const headers = calls.chats[0].headers
    for (const key of ["x-dumate-account-id", "x-appbuilder-dumate-account-id", "x-dumate-device-id"]) assert.equal(headers.get(key), null)
    assert.equal(headers.get("baggage"), `dumate.request_id=${headers.get("x-dumate-request-id")}`)
  }, { accountId: "" })
})

test("Request headers merge init overrides and preserve effective cancellation signal", async () => {
  await withGateway(async ({ loader, calls }) => {
    const requestController = new AbortController()
    const request = new Request(CHAT_URL, { method: "POST", headers: { "x-original": "retained", "x-override": "old" }, signal: requestController.signal, body: JSON.stringify({ model: "primary", stream: true }) })
    assert.equal((await loader.fetch(request, { headers: { "x-override": "new", "x-added": "added" } })).status, 200)
    assert.equal(calls.chats[0].headers.get("x-original"), "retained")
    assert.equal(calls.chats[0].headers.get("x-override"), "new")
    assert.equal(calls.chats[0].headers.get("x-added"), "added")
    assert.equal(calls.chats[0].body.stream, true)
    assert.ok(calls.chats[0].signal)
    requestController.abort()
    assert.equal(calls.chats[0].signal.aborted, true)
    const initController = new AbortController()
    const second = new Request(CHAT_URL, { method: "POST", signal: new AbortController().signal, body: '{"model":"other"}' })
    await loader.fetch(second, { signal: initController.signal })
    initController.abort()
    assert.equal(calls.chats[1].signal.aborted, true)
  })
})

test("readDeviceId only accepts validated overrides and synthetic fixture files", async () => {
  const { readDeviceId } = await import("../paths.mjs")
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join, resolve, sep } = await import("node:path")
  const directory = await mkdtemp(join(tmpdir(), "dumate-offline-device-"))
  const nested = join(directory, "qianfan_desk_xdg", "data", "sts")
  const valid = `1|synthetic-device.${"b".repeat(32)}`
  try {
    await mkdir(nested, { recursive: true })
    const file = join(nested, "device_id.json")
    assert.equal(await readDeviceId({ userDataDir: directory, env: {} }), "")
    for (const data of [valid, { deviceId: valid }, { device_id: valid }, { id: valid }]) {
      await writeFile(file, JSON.stringify(data))
      assert.equal(await readDeviceId({ userDataDir: directory, env: {} }), valid)
    }
    assert.equal(await readDeviceId({ userDataDir: directory, env: { DUMATE_DEVICE_ID: `  ${valid}  ` } }), valid)
    for (const value of ["", "spoofed", "1|bad.short", `1|bad.${"g".repeat(32)}`]) assert.equal(await readDeviceId({ userDataDir: directory, env: { DUMATE_DEVICE_ID: value } }), "")
    for (const data of ["broken-json", JSON.stringify({ deviceId: "bad" }), "null", "42"]) {
      await writeFile(file, data)
      assert.equal(await readDeviceId({ userDataDir: directory, env: {} }), "")
    }
  } finally {
    assert.ok(resolve(directory).startsWith(`${resolve(tmpdir())}${sep}dumate-offline-device-`))
    await rm(directory, { recursive: true, force: true })
  }
})

test("plugin instances keep independent cooldown guards and cache their own device lookup", async () => {
  const firstDevice = `1|first-fixture.${"c".repeat(32)}`
  const secondDevice = `1|second-fixture.${"d".repeat(32)}`
  await withGateway(async ({ send, calls, auth, setChat }) => {
    setChat((_, count) => count === 1 ? Response.json({ error: { message: "quota" } }, { status: 429 }) : Response.json({ ok: true }))
    assert.equal((await send()).status, 429)
    process.env.DUMATE_DEVICE_ID = secondDevice
    const hooks = await DuMatePlugin()
    const secondLoader = await hooks.auth.loader(async () => auth)
    assert.equal((await secondLoader.fetch(CHAT_URL, { method: "POST", body: '{"model":"primary"}' })).status, 200)
    assert.equal((await send("other")).status, 200)
    assert.deepEqual(calls.chats.map(call => call.headers.get("x-dumate-device-id")), [firstDevice, secondDevice, firstDevice])
  }, { device: firstDevice })
})

test("opposing fallback requests release primary queues before acquiring backup queues", { timeout: 3000 }, async () => {
  await withGateway(async ({ send, calls, setChat }) => {
    const bothStarted = deferred()
    let firstCalls = 0
    setChat(async () => {
      firstCalls++
      if (firstCalls === 2) bothStarted.resolve()
      await bothStarted.promise
      return Response.json({ error: { message: "quota" } }, { status: 429, headers: { "Retry-After": "60" } })
    })
    const responses = await Promise.all([send("a"), send("b")])
    assert.deepEqual(responses.map(res => res.status), [429, 429])
    assert.ok(calls.chats.length >= 2 && calls.chats.length <= 4)
  }, { fallback: "a,b" })
})

test("user limits preserve scope and never trigger an automatic model switch", async () => {
  await withGateway(async ({send, setChat, calls}) => {
    setChat(() => Response.json({error:{code:"user_rate_limit_exceeded",message:"quota"}}, {status:429}))
    for (let i=0; i<2; i++) {
      const r = await send()
      assert.equal(r.status,429)
      assert.equal(r.headers.get("X-Dumate-Limit-Scope"),"user")
      assert.ok(Number(r.headers.get("retry-after")) >= 60)
      const body = await r.json()
      assert.equal(body.error.code,"user_rate_limit_exceeded")
      assert.doesNotMatch(body.error.message,/其它模型不受影响/)
    }
    assert.equal(calls.chats.length,1)
  }, {fallback:"backup"})
})

test("403 access denial is cached only for that model and never retried", async () => {
  await withGateway(async ({send, setChat, calls}) => {
    setChat(() => Response.json({error:{code:"model_access_denied"}}, {status:403}))
    assert.equal((await send()).status,403)
    assert.equal((await send()).status,403)
    assert.equal(calls.chats.length,1)
    assert.equal((await send("other")).status,403)
    assert.equal(calls.chats.length,2)
  }, {fallback:"backup"})
})

test("pacing counts request duration and skips waits for queued cooldowns", async () => {
  const {createRateGuard} = await rate()
  let clock = 0
  const guard = createRateGuard({minIntervalMs:3000,now:()=>clock,sleep:async ms=>{clock+=ms}})
  await guard.enqueue("a","m",async()=>{clock+=4000})
  await guard.enqueue("a","m",async()=>{guard.record429("a","m",20)})
  for(let i=0;i<3;i++) await guard.enqueue("a","m",async()=>guard.getCooldownRemainingMs("a","m"))
  assert.equal(clock,4000)
})

test("SSE holds the queue through cancellation and queued abort is immediate", {timeout:2000}, async () => {
  await withGateway(async ({send,setChat,calls})=>{
    let cancelled = false
    setChat(()=>new Response(new ReadableStream({cancel(){cancelled=true}}),{headers:{"content-type":"text/event-stream"}}))
    const first = await send()
    const controller = new AbortController()
    const aborted = send("primary",{signal:controller.signal})
    const next = send()
    await new Promise(resolve=>setImmediate(resolve))
    controller.abort()
    await assert.rejects(aborted,{name:"AbortError"})
    assert.equal(calls.chats.length,1)
    await first.body.cancel()
    assert.equal(cancelled,true)
    await (await next).body.cancel()
    assert.equal(calls.chats.length,2)
  })
})

test("fallback uses original reasoning effort and byte bodies retain model identity", async () => {
  await withGateway(async ({send,setChat,calls})=>{
    setChat(({body})=>body.model==="deepseek-v41-flash"?Response.json({error:{message:"model quota"}},{status:429}):Response.json({ok:true}))
    const body = new TextEncoder().encode(JSON.stringify({model:"deepseek-v41-flash",reasoning_effort:"low"}))
    assert.equal((await send("primary",{body})).status,200)
    assert.equal(calls.chats[0].body.reasoning_effort,"high")
    assert.equal(calls.chats[1].body.enable_thinking,true)
  },{fallback:"qwen4-max"})
})

test("timing diagnostics preserve split SSE frames and omit content", async () => {
  const restore = saveEnv({DUMATE_TIMINGS:"1"})
  const original = console.error
  const logs=[]
  console.error=(...parts)=>logs.push(parts.join(" "))
  try {
    await withGateway(async ({send,setChat})=>{
      const data = ["reasoning_content","content"].map(key=>"data: "+JSON.stringify({choices:[{delta:{[key]:"private text"}}]})+"\n\n").join("")
      setChat(()=>new Response(new ReadableStream({start(c){
        for(const piece of [data.slice(0,12),data.slice(12)]) c.enqueue(new TextEncoder().encode(piece))
        c.close()
      }}),{headers:{"content-type":"text/event-stream"}}))
      assert.equal(await (await send()).text(),data)
      assert.equal(await (await send()).text(),data)
    })
    assert.match(logs[0],/firstReasoningMs/)
    assert.match(logs[0],/firstTextMs/)
    assert.doesNotMatch(logs.join(" "),/private text|FAKE/)
  } finally {console.error=original;restore()}
})

test("Qwen tool continuations retain active reasoning and visible code, including fallback", async () => {
  const restore = saveEnv({ DUMATE_KEEP_PAST_REASONING: "0" })
  try {
    await withGateway(async ({ send, setChat, calls }) => {
      const messages = [
        { role: "user", content: "write code" },
        { role: "assistant", content: "const answer = 42", reasoning_content: "past".repeat(5000) },
        { role: "user", content: "run tests" },
        { role: "assistant", content: "", reasoning_content: "active", tool_calls: [{ id: "a", type: "function", function: { name: "run", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "a", content: "passed" },
      ]
      const request = { model: "qwen4-max", messages, reasoning_effort: "low", tools: [{type:"function",function:{name:"run"}}] }
      const body = JSON.stringify(request)
      setChat(({body}) => body.model === "qwen4-max"
        ? Response.json({error:{message:"model quota"}}, {status:429})
        : Response.json({ok:true}))
      assert.equal((await send("qwen4-max", {body})).status, 200)
      const [primary, backup] = calls.chats.map(x => x.body)
      assert.equal(primary.enable_thinking, true)
      assert.equal(primary.thinking.type, "enabled")
      assert.equal(primary.reasoning_effort, undefined)
      assert.deepEqual(primary.tools, request.tools)
      assert.deepEqual(primary.messages[1], {role:"assistant", content:"const answer = 42"})
      assert.deepEqual(primary.messages.slice(2), messages.slice(2))
      assert.deepEqual(backup, {...request, model:"backup"})
    }, { fallback:"backup" })
  } finally { restore() }
})

test("split terminal event releases queue without waiting for TCP close", {timeout:2000}, async () => {
  await withGateway(async ({send, setChat, calls}) => {
    const pieces = ['data: {"content":"[DONE]"}\r\n\r\n', 'data: [DO', 'NE]\r\n', '\r\n']
    let cancelled = 0
    setChat(() => new Response(new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece))
      },
      cancel() { cancelled++ },
    }), {headers:{"content-type":"text/event-stream"}}))
    const first = await send("qwen4-max")
    const next = send("qwen4-max")
    assert.equal(await first.text(), pieces.join(""))
    assert.equal(await (await next).text(), pieces.join(""))
    assert.equal(calls.chats.length, 2)
    assert.equal(cancelled, 2)
  })
})
