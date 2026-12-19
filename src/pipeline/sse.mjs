// Line-preserving SSE stream transform: buffer split lines across chunks without
// buffering the whole response, keep LF/CRLF and blank lines intact.
//
// releaseOnEnd marks a response body as finished: the account's in-flight slot is held until
// the stream really ends, cancelled, or the upstream fails, so one streaming answer counts as
// one request for the whole time it is being read.

/** The response no longer comes from upstream; the slot and the cooldown must not wait on it. */
export function isUpstreamBroken(err) {
  const code = String(err?.code ?? err?.name ?? "")
  return err?.name === "TimeoutError" || /UND_ERR|ECONN|EPIPE|ERR_STREAM_PREMATURE_CLOSE|AbortError/i.test(code)
}

/** Attach a reader that releases `release` when the body ends, is cancelled or errors. */
export function releaseOnEnd(body, release) {
  if (!body || typeof release !== "function") return body
  let released = false
  const once = (broken = false) => {
    if (released) return
    released = true
    release(broken)
  }
  const reader = body.getReader()
  // A release that outlives its controller (the host detached the stream) must still happen.
  reader.closed.then(
    () => once(false),
    () => once(false),
  )
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          once(false)
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (err) {
        once(isUpstreamBroken(err))
        controller.error(err)
      }
    },
    cancel(reason) {
      const pending = reader.cancel(reason)
      // The host stopped reading: its request is over, so the slot is free and the lane is alive.
      once(false)
      return pending
    },
  })
}

export function transformSseStream(body, transformLine) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  const emit = (controller, line, ending) => {
    controller.enqueue(encoder.encode(transformLine(line) + ending))
  }
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
        let cut = buffer.indexOf("\n")
        while (cut >= 0) {
          const raw = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 1)
          if (raw.endsWith("\r")) {
            emit(controller, raw.slice(0, -1), "\r\n")
          } else {
            emit(controller, raw, "\n")
          }
          cut = buffer.indexOf("\n")
        }
      },
      flush(controller) {
        buffer += decoder.decode()
        if (buffer) {
          emit(controller, buffer, "")
          buffer = ""
        }
      },
    }),
  )
}
