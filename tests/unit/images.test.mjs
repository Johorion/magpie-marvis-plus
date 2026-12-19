// Image input normalization and SSRF guards (all network mocked).

import test from "node:test"
import assert from "node:assert/strict"

import { InvalidImageError, normalizeMessages } from "../../src/pipeline/images.mjs"
import { PNG_BASE64, PNG_BYTES, PNG_DATA_URI } from "../fixtures/helpers.mjs"

const PUBLIC_LOOKUP = async () => [{ address: "93.184.216.34", family: 4 }]
const PRIVATE_LOOKUP = async () => [{ address: "127.0.0.1", family: 4 }]

function neverFetch(calls = []) {
  return async (url, init) => {
    calls.push({ url, init })
    throw new Error("fetch should not be called")
  }
}

function pngResponse(headers = {}) {
  return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png", ...headers } })
}

test("data URI and text-only messages stay the same reference", async () => {
  const calls = []
  const messages = [
    { role: "user", content: "text only" },
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: PNG_DATA_URI, detail: "high" } },
      ],
    },
  ]
  const out = await normalizeMessages(messages, neverFetch(calls))
  assert.equal(out, messages)
  assert.equal(out[1].content[1].image_url.url, PNG_DATA_URI)
  assert.equal(out[1].content[1].image_url.detail, "high")
  assert.equal(calls.length, 0)
})

test("bare base64 becomes a data URI based on sniffed image header", async () => {
  const [message] = await normalizeMessages([
    { role: "user", content: [{ type: "image_url", image_url: { url: PNG_BASE64 } }] },
  ])
  assert.equal(message.content[0].image_url.url, PNG_DATA_URI)
})

test("bare base64 accepts url-safe alphabet and missing padding", async () => {
  const urlSafe = PNG_BASE64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const [message] = await normalizeMessages([
    { role: "user", content: [{ type: "image_url", image_url: { url: urlSafe } }] },
  ])
  assert.equal(message.content[0].image_url.url, PNG_DATA_URI)
})

test("data URI with a wrong declared mime is re-encoded from the sniffed bytes", async () => {
  const [message] = await normalizeMessages([
    { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${PNG_BASE64}` } }] },
  ])
  assert.equal(message.content[0].image_url.url, PNG_DATA_URI)
})

test("bare base64 for JPEG / GIF / WebP is recognized", async () => {
  const samples = [
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), "image/jpeg"],
    [Buffer.from("GIF89a" + "00000000", "ascii"), "image/gif"],
    [Buffer.from("RIFF0000WEBP0000", "ascii"), "image/webp"],
  ]
  for (const [bytes, mime] of samples) {
    const [message] = await normalizeMessages([
      { role: "user", content: [{ type: "image_url", image_url: { url: bytes.toString("base64") } }] },
    ])
    assert.equal(message.content[0].image_url.url, `data:${mime};base64,${bytes.toString("base64")}`)
  }
})

test("Anthropic base64 image part converts to OpenAI image_url and drops source", async () => {
  const [message] = await normalizeMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "这是什么颜色？" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
      ],
    },
  ])
  assert.deepEqual(message.content[0], { type: "text", text: "这是什么颜色？" })
  assert.deepEqual(message.content[1], { type: "image_url", image_url: { url: PNG_DATA_URI } })
  assert.equal(message.content[1].source, undefined)
})

test("Anthropic malformed image part throws InvalidImageError instead of dropping the image", async () => {
  for (const part of [
    { type: "image", source: { type: "unknown" } },
    { type: "image" },
    { type: "image", source: { type: "base64" } },
    { type: "image", source: { type: "url" } },
    { type: "image", source: { type: "base64", data: "" } },
  ]) {
    await assert.rejects(
      () => normalizeMessages([{ role: "user", content: [part] }], neverFetch()),
      InvalidImageError,
      JSON.stringify(part),
    )
  }
})

test("http(s) image URL is downloaded without auth headers, redirect forbidden, then data-URI encoded", async () => {
  const calls = []
  const messages = await normalizeMessages(
    [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
    async (url, init) => {
      calls.push({ url, init })
      return pngResponse()
    },
    PUBLIC_LOOKUP,
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://example.com/a.png")
  assert.equal(calls[0].init.headers, undefined)
  assert.equal(calls[0].init.redirect, "error")
  assert.ok(calls[0].init.signal instanceof AbortSignal)
  assert.equal(messages[0].content[0].image_url.url, PNG_DATA_URI)
})

test("public IP URL skips DNS lookup and downloads", async () => {
  const calls = []
  let lookedUp = false
  const messages = await normalizeMessages(
    [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://93.184.216.34/a.png" } }] }],
    async (url) => {
      calls.push(url)
      return pngResponse()
    },
    async () => {
      lookedUp = true
      return []
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(lookedUp, false)
  assert.equal(messages[0].content[0].image_url.url, PNG_DATA_URI)
})

test("IPv4-mapped IPv6 with a public IPv4 address is still allowed", async () => {
  const calls = []
  const messages = await normalizeMessages(
    [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://[::ffff:8.8.8.8]/a.png" } }] }],
    async (url) => {
      calls.push(url)
      return pngResponse()
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(messages[0].content[0].image_url.url, PNG_DATA_URI)
})

test("Anthropic source.url downloads to data URI", async () => {
  const calls = []
  const messages = await normalizeMessages(
    [
      {
        role: "user",
        content: [{ type: "image", source: { type: "url", url: "https://93.184.216.34/b.png" } }],
      },
    ],
    async (url, init) => {
      calls.push({ url, init })
      return pngResponse()
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.redirect, "error")
  assert.deepEqual(messages[0].content[0], { type: "image_url", image_url: { url: PNG_DATA_URI } })
})

test("loopback, private, link-local and IPv6 reserved addresses are rejected before fetch", async () => {
  const urls = [
    "http://127.0.0.1/a.png",
    "http://127.1.2.3/a.png",
    "http://0.0.0.0/a.png",
    "http://10.0.0.5/a.png",
    "http://169.254.169.254/latest/meta-data",
    "http://172.16.0.1/a.png",
    "http://172.31.255.255/a.png",
    "http://192.168.1.1/a.png",
    "http://192.0.2.1/a.png",
    "http://100.64.0.1/a.png",
    "http://198.18.0.1/a.png",
    "http://224.0.0.1/a.png",
    "http://[::1]/a.png",
    "http://[::]/a.png",
    "http://[fe80::1]/a.png",
    "http://[fc00::1]/a.png",
    "http://[fd12::1]/a.png",
    "http://[::ffff:127.0.0.1]/a.png",
    "http://[::ffff:7f00:1]/a.png",
    "http://[::7f00:1]/a.png",
    "http://[64:ff9b::7f00:1]/a.png",
    "http://[64:ff9b:1::1]/a.png",
    "http://[100::1]/a.png",
    "http://[2001:db8::1]/a.png",
    "http://[2002:7f00:1::]/a.png",
    "http://[fec0::1]/a.png",
    "http://[ff02::1]/a.png",
  ]
  for (const url of urls) {
    const calls = []
    await assert.rejects(
      () =>
        normalizeMessages(
          [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
          neverFetch(calls),
          PUBLIC_LOOKUP,
        ),
      InvalidImageError,
      url,
    )
    assert.equal(calls.length, 0, `no fetch for ${url}`)
  }
})

test("domain resolving only to private or reserved addresses is rejected (DNS pre-check)", async () => {
  const calls = []
  await assert.rejects(
    () =>
      normalizeMessages(
        [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
        neverFetch(calls),
        PRIVATE_LOOKUP,
      ),
    InvalidImageError,
  )
  assert.equal(calls.length, 0)
  await assert.rejects(
    () =>
      normalizeMessages(
        [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
        neverFetch(calls),
        async () => [
          { address: "0.0.0.0", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      ),
    InvalidImageError,
  )
  assert.equal(calls.length, 0)
})

test("public IPv6 literal URL is allowed and downloaded directly", async () => {
  const calls = []
  const messages = await normalizeMessages(
    [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://[2606:4700:4700::1111]/a.png" } }] }],
    async (url) => {
      calls.push(url)
      return pngResponse()
    },
    async () => {
      throw new Error("literal IP should skip DNS lookup")
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(messages[0].content[0].image_url.url, PNG_DATA_URI)
})

test("DNS answers mixing a public record with a routable private record are rejected", async () => {
  const calls = []
  await assert.rejects(
    () =>
      normalizeMessages(
        [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://mixed.example.com/a.png" } }] }],
        neverFetch(calls),
        async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      ),
    InvalidImageError,
  )
  assert.equal(calls.length, 0)
})

test("DNS lookup failure or empty answer is rejected", async () => {
  const calls = []
  await assert.rejects(
    () =>
      normalizeMessages(
        [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://nope.invalid/a.png" } }] }],
        neverFetch(calls),
        async () => {
          throw new Error("ENOTFOUND")
        },
      ),
    InvalidImageError,
  )
  await assert.rejects(
    () =>
      normalizeMessages(
        [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://empty.invalid/a.png" } }] }],
        neverFetch(calls),
        async () => [],
      ),
    InvalidImageError,
  )
  assert.equal(calls.length, 0)
})

test("DNS answers mixing a public record with sinkhole 0.0.0.0 are allowed", async () => {
  const calls = []
  const messages = await normalizeMessages(
    [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://cdn.example.com/a.png" } }] }],
    async (url) => {
      calls.push(url)
      return pngResponse()
    },
    async () => [
      { address: "2606:4700::6810:84e5", family: 6 },
      { address: "0.0.0.0", family: 4 },
    ],
  )
  assert.equal(calls.length, 1)
  assert.equal(messages[0].content[0].image_url.url, PNG_DATA_URI)
})

test("URLs with embedded credentials are rejected before lookup or fetch", async () => {
  const calls = []
  await assert.rejects(
    () =>
      normalizeMessages(
        [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "https://user:pass@93.184.216.34/a.png" } }],
          },
        ],
        neverFetch(calls),
        PUBLIC_LOOKUP,
      ),
    InvalidImageError,
  )
  assert.equal(calls.length, 0)
})

test("redirect is forbidden: a redirect error from fetch becomes InvalidImageError", async () => {
  const calls = []
  await assert.rejects(
    () =>
      normalizeMessages(
        [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
        async (url, init) => {
          calls.push(init)
          throw new TypeError("redirect mode is set to error")
        },
        PUBLIC_LOOKUP,
      ),
    InvalidImageError,
  )
  assert.equal(calls[0].redirect, "error")
})

test("remote download failures: non-OK status, empty body, non-image body, oversize header, network error", async () => {
  const cases = [
    async () => new Response("nope", { status: 404 }),
    async () => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "image/png" } }),
    async () => new Response("<html>not an image</html>", { status: 200, headers: { "content-type": "text/html" } }),
    async () =>
      new Response(PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(21 * 1024 * 1024) },
      }),
    async () => {
      throw new TypeError("network down")
    },
  ]
  for (const fetchImpl of cases) {
    await assert.rejects(
      () =>
        normalizeMessages(
          [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
          fetchImpl,
          PUBLIC_LOOKUP,
        ),
      InvalidImageError,
    )
  }
})

test("unsupported data URI forms and malformed base64 are rejected", async () => {
  const urls = [
    "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
    "data:image/png,rawbytes",
    "data:image/png;base64",
    "data:image/png;base64,",
    "data:image/png;base64,not*base64!",
    "data:image/png;base64,AAAAA",
    "data:image/bmp;base64,AAAA",
    "data:application/octet-stream;base64,AAAA",
    "",
    "   ",
  ]
  for (const url of urls) {
    await assert.rejects(
      () => normalizeMessages([{ role: "user", content: [{ type: "image_url", image_url: { url } }] }], neverFetch()),
      InvalidImageError,
      JSON.stringify(url),
    )
  }
})

test("data URI larger than 20 MiB is rejected", async () => {
  const huge = "A".repeat(Math.ceil((20 * 1024 * 1024) / 3) * 4 + 8)
  await assert.rejects(
    () =>
      normalizeMessages([
        { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${huge}` } }] },
      ]),
    InvalidImageError,
  )
})

test("image_url string form is accepted and non-image parts are left alone", async () => {
  const url = PNG_DATA_URI
  const messages = [
    { role: "user", content: [{ type: "image_url", image_url: url }, { type: "text", text: "hi" }, null] },
    { role: "assistant", content: "plain string content" },
    null,
  ]
  const out = await normalizeMessages(messages)
  assert.equal(out, messages)
  assert.equal(out[0].content[0].image_url, url)
})

test("normalizeMessages passes non-array inputs and messages with array-free content through", async () => {
  assert.equal(await normalizeMessages(null), null)
  assert.equal(await normalizeMessages(undefined), undefined)
  const messages = [{ role: "user", content: "plain" }, { role: "assistant", content: { not: "array" } }]
  assert.equal(await normalizeMessages(messages), messages)
})

test("mixed content array: only the changed message gets a new object", async () => {
  const plain = { role: "assistant", content: [{ type: "text", text: "unchanged" }] }
  const messages = [
    { role: "user", content: [{ type: "image_url", image_url: { url: PNG_BASE64 } }] },
    plain,
  ]
  const out = await normalizeMessages(messages)
  assert.notEqual(out, messages)
  assert.notEqual(out[0], messages[0])
  assert.equal(out[1], plain)
  assert.equal(out[0].content[0].image_url.url, PNG_DATA_URI)
})
