// Keep the shared UI levels while sending DuMate's supported controls.
export function normalizeReasoningBody(body, models = {}) {
  let text
  if (typeof body === "string") text = body
  else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) text = new TextDecoder().decode(body)
  else return body
  let request
  try { request = JSON.parse(text) } catch { return body }
  const id = typeof request?.model === "string" ? request.model.replace(/^dumate\//i, "") : ""
  const effort = request?.reasoning_effort
  if (!["none", "low", "medium", "high", "max"].includes(effort)) return body
  const v41 = id === "deepseek-v41-flash"
  const info = models[id]?.thinking ?? (id === "qwen4-max" ? { mode: "switchable" } : undefined)
  if (!v41 && !info) return body
  if (info?.mode === "never" || (info?.mode === "always" && effort === "none")) {
    delete request.reasoning_effort
    return JSON.stringify(request)
  }
  if (info?.mode === "always") return body
  if (v41 && effort === "medium") return body
  // Qwen only declares an on/off switch. Honor explicit thinking overrides on low.
  const binary = !v41 && !info?.levels?.length
  const fast = id === "qwen4-max" && binary && effort === "low" &&
    request.thinking?.type !== "enabled" && request.enable_thinking !== true
  const enabled = effort !== "none" && !fast
  if (!enabled || binary) delete request.reasoning_effort
  else if (v41 && effort === "low") request.reasoning_effort = "high"
  request.thinking = { ...request.thinking, type: enabled ? "enabled" : "disabled" }
  request.enable_thinking = enabled
  return JSON.stringify(request)
}
