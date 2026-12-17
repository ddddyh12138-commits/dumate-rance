// A new user message after a final answer completes a turn. Preserve all
// visible messages, tools, tool results and the entire current reasoning chain.
function compactPastReasoning(messages) {
  if (!Array.isArray(messages)) return
  let copy
  for (let i = 0; i + 1 < messages.length; i++) {
    if (messages[i + 1]?.role !== "user") continue
    const msg = messages[i]
    if (msg?.role !== "assistant" || typeof msg.reasoning_content !== "string" ||
        !msg.reasoning_content || typeof msg.content !== "string" || !msg.content.trim() ||
        msg.tool_calls?.length || msg.function_call) continue
    copy ??= messages.slice()
    copy[i] = { ...msg }
    delete copy[i].reasoning_content
  }
  return copy
}

// Parse large coding sessions once. Derive each attempt from the same input
// so a fallback never inherits the primary model's switches or trimming.
export function prepareChat(body, models = {}) {
  let text = body
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) text = new TextDecoder().decode(body)
  let parsed
  if (typeof text === "string") {
    try { parsed = JSON.parse(text) } catch {}
  }
  const model = typeof parsed?.model === "string" ? parsed.model : ""
  return {
    model,
    forModel(target = model) {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body
      const original = target === model ? body : undefined
      return normalize({ ...parsed, model: target }, models, original)
    },
  }
}

export function normalizeReasoningBody(body, models = {}) {
  return prepareChat(body, models).forModel()
}

function normalize(request, models, original) {
  const id = typeof request?.model === "string" ? request.model.replace(/^dumate\//i, "") : ""
  const effort = request?.reasoning_effort
  if (id === "qwen4-max" && process.env.DUMATE_KEEP_PAST_REASONING !== "1") {
    const compact = compactPastReasoning(request.messages)
    if (compact) {
      request.messages = compact
      original = undefined
    }
  }
  if (!["none", "low", "medium", "high", "max"].includes(effort)) return original ?? JSON.stringify(request)
  const v41 = id === "deepseek-v41-flash"
  const info = models[id]?.thinking ?? (id === "qwen4-max" ? { mode: "switchable" } : undefined)
  if (!v41 && !info) return original ?? JSON.stringify(request)
  if (info?.mode === "never" || (info?.mode === "always" && effort === "none")) {
    delete request.reasoning_effort
    return JSON.stringify(request)
  }
  if (info?.mode === "always") return original ?? JSON.stringify(request)
  if (v41 && effort === "medium") return original ?? JSON.stringify(request)
  // A binary switch cannot express different reasoning budgets.
  const binary = !v41 && !info?.levels?.length
  const enabled = effort !== "none"
  if (!enabled || binary) delete request.reasoning_effort
  else if (v41 && effort === "low") request.reasoning_effort = "high"
  request.thinking = { ...request.thinking, type: enabled ? "enabled" : "disabled" }
  request.enable_thinking = enabled
  return JSON.stringify(request)
}
