import test from "node:test"
import assert from "node:assert/strict"
import { normalizeReasoningBody } from "../reasoning.mjs"

test("mapping leaves other models, missing/unknown effort and malformed bodies untouched", () => {
  for (const body of [
    JSON.stringify({ model: "model-text", reasoning_effort: "none" }),
    JSON.stringify({ model: "deepseek-v41-flash", thinking: { type: "disabled" } }),
    JSON.stringify({ model: "deepseek-v41-flash", reasoning_effort: "future-level" }),
    "invalid JSON", "null", undefined,
  ]) assert.equal(normalizeReasoningBody(body), body)
})

test("encoded request bodies receive the same mapping without changing tools or messages", () => {
  const request = { model: "deepseek-v41-flash", reasoning_effort: "low", messages: [{ role: "user", content: "你好" }], tools: [{ type: "function", function: { name: "read" } }] }
  const encoded = new TextEncoder().encode(JSON.stringify(request))
  for (const body of [encoded, encoded.buffer]) {
    const mapped = JSON.parse(normalizeReasoningBody(body))
    assert.equal(mapped.reasoning_effort, "high")
    assert.deepEqual(mapped.messages, request.messages)
    assert.deepEqual(mapped.tools, request.tools)
  }
})

test("switchable model controls survive catalog serialization without private fields", async () => {
  const {importModels} = await import("../models.mjs")
  const input = {
    "qwen4-max": {mode:"switchable", secret:"never-saved"},
    "kimi-k31": {mode:"switchable", levels:["low","medium","high"]},
    "glm-53": {mode:"always",levels:["low","high"]},
    "never": {mode:"never"},
  }
  const models = Object.fromEntries(Object.entries(input).map(([id,thinking])=>[id,{id,thinking,limit:{context:1000,output:100}}]))
  const load = models => importModels({provider:{QianfanPersonalQuota:{models}}}).models
  const catalog = load(JSON.parse(JSON.stringify(load(models))))
  assert.doesNotMatch(JSON.stringify(catalog),/never-saved/)
  assert.equal(catalog["qwen4-max"].reasoning,true)
  assert.deepEqual(Object.keys(catalog["qwen4-max"].variants),["none","low","high"])
  const map = (model, reasoning_effort, extra={}) => JSON.parse(normalizeReasoningBody(JSON.stringify({model,reasoning_effort,...extra}),catalog))
  assert.equal(map("qwen4-max","low").enable_thinking,true)
  assert.equal(map("qwen4-max","low",{enable_thinking:true}).enable_thinking,true)
  assert.equal(map("qwen4-max","high").thinking.type,"enabled")
  assert.equal(map("qwen4-max","none").reasoning_effort,undefined)
  assert.equal(map("kimi-k31","low").reasoning_effort,"low")
  assert.equal(map("kimi-k31","none").enable_thinking,false)
  assert.equal(map("glm-53","none").thinking,undefined)
  assert.equal(map("never","high").reasoning_effort,undefined)
})

test("Qwen history trimming never removes tool turns or edits an active answer", () => {
  const messages = [
    {role:"assistant", content:"running", tool_calls:[{id:"1"}], reasoning_content:"keep"},
    {role:"user", content:"continue"},
    {role:"assistant", content:"", reasoning_content:"incomplete"},
    {role:"user", content:"continue"},
    {role:"assistant", content:"answer", reasoning_content:"active"},
  ]
  const original = process.env.DUMATE_KEEP_PAST_REASONING
  try {
    process.env.DUMATE_KEEP_PAST_REASONING = "0"
    const body = JSON.stringify({model:"qwen4-max",messages})
    assert.equal(normalizeReasoningBody(body),body)
    messages.push({role:"user", content:"next"})
    const next = JSON.stringify({model:"qwen4-max",messages})
    assert.equal(JSON.parse(normalizeReasoningBody(next)).messages[4].reasoning_content,undefined)
    process.env.DUMATE_KEEP_PAST_REASONING = "1"
    assert.equal(normalizeReasoningBody(next),next)
  } finally {
    if (original === undefined) delete process.env.DUMATE_KEEP_PAST_REASONING
    else process.env.DUMATE_KEEP_PAST_REASONING = original
  }
})
