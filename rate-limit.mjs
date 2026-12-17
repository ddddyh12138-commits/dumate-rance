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
  return `模型 ${bareModelName(model)} 触发限流：${original || "上游限流"}（${seconds > 0 ? `约 ${seconds} 秒后恢复` : "稍后恢复"}）`
}

export async function rewriteRateLimit429(res, model, { retryAfterSecs } = {}) {
  const headers = new Headers(res.headers)
  const secs = retryAfterSecs || extractRetryAfterSeconds(headers)
  if (secs > 0) headers.set("Retry-After", String(secs))
  headers.delete("content-length")
  headers.delete("content-encoding")
  const text = await res.text()
  const bare = bareModelName(model)
  let parsed
  try { parsed = JSON.parse(text) } catch {}
  const userLimit = /user_rate_limit_exceeded|account_rate_limit_exceeded|用户级限流|账号级限流/i.test(text)
  headers.set("X-Dumate-Limit-Scope", userLimit ? "user" : "model")
  let body = text
  try {
    if (!parsed || typeof parsed !== "object") throw new Error("plain response")
    if (bare) {
      const original = parsed?.error?.message ?? parsed?.error?.msg ?? parsed?.error?.detail ?? parsed?.message ?? parsed?.msg ?? parsed?.detail ?? ""
      if (!String(original).toLowerCase().includes(bare.toLowerCase())) {
        const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
        const error = payload.error && typeof payload.error === "object" && !Array.isArray(payload.error) ? payload.error : {}
        body = JSON.stringify({ ...payload, error: { ...error, message: rateLimitMessage(bare, userLimit && !String(original).includes("用户级限流") ? "用户级限流 " + original : original, secs) } })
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
  const userLimits = new Map()
  const denied = new Map()
  const queues = new Map()
  const lastRequestAt = new Map()
  const keyOf = (accountKey, model) => `${accountKey}::${bareModelName(model)}`

  return {
    getCooldownRemainingMs(accountKey, model) {
      return Math.max(0, (cooldowns.get(keyOf(accountKey, model)) ?? 0) - now())
    },
    isUserLimit(accountKey, model) {
      return userLimits.get(keyOf(accountKey, model)) > now()
    },
    recordDenied(accountKey, model) {
      denied.set(keyOf(accountKey, model), now() + 60_000)
    },
    isDenied(accountKey, model) {
      return denied.get(keyOf(accountKey, model)) > now()
    },
    record429(accountKey, model, retryAfterSecs, userLimit = false) {
      const key = keyOf(accountKey, model)
      const waitMs = (retryAfterSecs > 0 ? retryAfterSecs * 1000 : 60_000) + cooldownBufferMs
      if (userLimit) userLimits.set(key, Math.max(userLimits.get(key) ?? 0, now() + waitMs))
      cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, now() + waitMs))
    },
    buildLocal429Response(model, remainingMs, accountKey) {
      const user = this.isUserLimit(accountKey, model)
      const seconds = Math.ceil(Math.max(0, remainingMs) / 1000)
      return Response.json({ error: { code: user ? "user_rate_limit_exceeded" : "rate_limit_exceeded", type: "rate_limit_exceeded", message: rateLimitMessage(model, user ? "用户级限流，本地冷却中" : "本地冷却中", seconds) } }, { status: 429, headers: { "Retry-After": String(seconds), "X-Dumate-Limit-Scope": user ? "user" : "model" } })
    },
    enqueue(accountKey, model, fn, signal, startedAt = now()) {
      const key = keyOf(accountKey, model)
      const blocked = () => cooldowns.get(key) > now() || denied.get(key) > now()
      let finished
      const result = (queues.get(key) ?? Promise.resolve()).then(async () => {
        signal?.throwIfAborted()
        if (blocked()) return fn()
        const previous = lastRequestAt.get(key)
        if (previous !== undefined) {
          const delay = interval - (now() - previous)
          if (delay > 0) await sleep(delay)
        }
        signal?.throwIfAborted()
        if (blocked()) return fn()
        lastRequestAt.set(key, now())
        const sentAt = now()
        const response = await fn()
        const timing = process.env.DUMATE_TIMINGS === "1" && response instanceof Response
          ? { status: response.status, beforeSendMs: sentAt - startedAt, headersMs: now() - sentAt } : null
        const report = () => {
          if (timing) console.error("[dumate]", JSON.stringify({ ...timing, elapsedMs: now() - startedAt }))
        }
        if (!response?.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) { report(); return response }
        // Return headers immediately, but keep this slot until the stream ends.
        let release
        finished = new Promise(resolve => { release = resolve })
        const reader = response.body.getReader()
        let ended = false
        const complete = detectStreamEnd()
        const inspect = timing && inspectEvents(timing, () => now() - startedAt)
        const done = () => {
          if (ended) return
          ended = true
          report()
          signal?.removeEventListener("abort", abort)
          release()
        }
        const abort = () => { done(); void reader.cancel(signal.reason).catch(() => {}) }
        signal?.addEventListener("abort", abort, { once: true })
        if (signal?.aborted) abort()
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              const part = await reader.read()
              if (part.done) { done(); controller.close() }
              else {
                inspect?.(part.value)
                const terminal = complete(part.value)
                controller.enqueue(part.value)
                if (terminal) {
                  done()
                  controller.close()
                  void reader.cancel().catch(() => {})
                }
              }
            } catch (error) { done(); controller.error(error) }
          },
          cancel(reason) { done(); return reader.cancel(reason) },
        })
        return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
      })
      // Store a fulfilled tail so a failed request never poisons its queue.
      const tail = result.then(() => finished, () => {})
      queues.set(key, tail)
      void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
      if (!signal) return result
      return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
        if (signal.aborted) abort()
        result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
      })
    },
  }
}

// Decode only when diagnostics are enabled. Never log event data.
function inspectEvents(timing, elapsed) {
  const decoder = new TextDecoder()
  let pending = ""
  return bytes => {
    timing.firstChunkMs ??= elapsed()
    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n")
    pending = lines.pop().slice(-65536)
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      try {
        const delta = JSON.parse(line.slice(5)).choices?.[0]?.delta
        if (delta?.reasoning_content || delta?.reasoning) timing.firstReasoningMs ??= elapsed()
        if (delta?.content) timing.firstTextMs ??= elapsed()
      } catch {}
    }
  }
}

// Some gateways keep the transport open after the last OpenAI SSE event.
// Match only a complete terminal event, including when split across chunks.
// Limit inspection to a short suffix, independent of the size of tool output.
function detectStreamEnd() {
  let tail = "\n\n"
  return bytes => {
    tail = (tail + String.fromCharCode(...bytes.subarray(-48))).slice(-48)
    return /\r?\n\r?\ndata: *\[DONE\] *\r?\n\r?\n$/.test(tail)
  }
}
