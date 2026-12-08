export function bareModelName(model) {
  // Slashes within real gateway IDs (e.g. dm-auto-model/text.L0) are significant.
  return typeof model === "string" ? model.trim().replace(/^dumate\//i, "") : ""
}

export function extractModelFromBody(bodyText) {
  try {
    const body = JSON.parse(bodyText)
    return typeof body?.model === "string" ? body.model : ""
  } catch {
    return ""
  }
}

export function replaceModelInBody(bodyText, nextModel) {
  try {
    const body = JSON.parse(bodyText)
    if (!body || typeof body !== "object" || Array.isArray(body)) return bodyText
    return JSON.stringify({ ...body, model: bareModelName(nextModel) })
  } catch {
    return bodyText
  }
}

export function parseFallbackModels(env = process.env) {
  return String(env.DUMATE_FALLBACK_MODELS ?? "").split(",").map((model) => model.trim()).filter(Boolean)
}

export function extractRetryAfterSeconds(headers) {
  let seconds = 0
  const standard = headers.get("retry-after")?.trim()
  if (standard) {
    const numeric = Number(standard)
    const value = Number.isFinite(numeric) ? numeric : (Date.parse(standard) - Date.now()) / 1000
    if (Number.isFinite(value) && value > 0) seconds = Math.ceil(value)
  }
  for (const [name, raw] of headers) {
    if (name.toLowerCase() === "retry-after-ms" || name.toLowerCase().endsWith("-retry-after-ms")) {
      const value = Number(raw)
      if (Number.isFinite(value) && value > 0) seconds = Math.max(seconds, Math.ceil(value / 1000))
    }
  }
  return seconds
}

function rateLimitMessage(model, original, seconds) {
  return `模型 ${bareModelName(model)} 触发限流：${original || "上游限流"}（${seconds > 0 ? `约 ${seconds} 秒后恢复` : "稍后恢复"}，同账号其它模型不受影响）`
}

export async function rewriteRateLimit429(res, model, { retryAfterSecs } = {}) {
  const headers = new Headers(res.headers)
  const secs = retryAfterSecs || extractRetryAfterSeconds(headers)
  if (secs > 0) headers.set("Retry-After", String(secs))
  headers.delete("content-length")
  headers.delete("content-encoding")
  const text = await res.text()
  const bare = bareModelName(model)
  let body = text
  try {
    const parsed = JSON.parse(text)
    if (bare) {
      const original = parsed?.error?.message ?? parsed?.error?.msg ?? parsed?.error?.detail ?? parsed?.msg ?? parsed?.detail ?? ""
      if (!String(original).toLowerCase().includes(bare.toLowerCase())) {
        const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
        const error = payload.error && typeof payload.error === "object" && !Array.isArray(payload.error) ? payload.error : {}
        body = JSON.stringify({ ...payload, error: { ...error, message: rateLimitMessage(bare, original, secs) } })
        headers.set("Content-Type", "application/json; charset=utf-8")
      }
    }
  } catch {
    if (bare) {
      body = JSON.stringify({ error: { code: "rate_limit_exceeded", type: "rate_limit_exceeded", message: rateLimitMessage(bare, text, secs) } })
      headers.set("Content-Type", "application/json; charset=utf-8")
    }
  }
  return new Response(body, { status: 429, headers })
}

export function createRateGuard({ minIntervalMs, cooldownBufferMs = 5000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const configured = minIntervalMs ?? process.env.DUMATE_MIN_INTERVAL_MS
  const interval = configured !== undefined && String(configured).trim() !== "" && Number.isFinite(Number(configured)) && Number(configured) >= 0 ? Number(configured) : 3000
  const cooldowns = new Map()
  const queues = new Map()
  const lastRequestAt = new Map()
  const keyOf = (accountKey, model) => `${accountKey}::${bareModelName(model)}`

  return {
    getCooldownRemainingMs(accountKey, model) {
      return Math.max(0, (cooldowns.get(keyOf(accountKey, model)) ?? 0) - now())
    },
    record429(accountKey, model, retryAfterSecs) {
      const key = keyOf(accountKey, model)
      const waitMs = (retryAfterSecs > 0 ? retryAfterSecs * 1000 : 60_000) + cooldownBufferMs
      cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, now() + waitMs))
    },
    buildLocal429Response(model, remainingMs) {
      const seconds = Math.ceil(Math.max(0, remainingMs) / 1000)
      return Response.json({ error: { code: "rate_limit_exceeded", type: "rate_limit_exceeded", message: rateLimitMessage(model, "本地冷却中", seconds) } }, { status: 429, headers: { "Retry-After": String(seconds) } })
    },
    enqueue(accountKey, model, fn) {
      const key = keyOf(accountKey, model)
      const result = (queues.get(key) ?? Promise.resolve()).then(async () => {
        const previous = lastRequestAt.get(key)
        if (previous !== undefined) {
          const delay = interval - (now() - previous)
          if (delay > 0) await sleep(delay)
        }
        try {
          return await fn()
        } finally {
          lastRequestAt.set(key, now())
        }
      })
      // Store a fulfilled tail so a failed request never poisons its queue.
      const tail = result.catch(() => {})
      queues.set(key, tail)
      void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
      return result
    },
  }
}
