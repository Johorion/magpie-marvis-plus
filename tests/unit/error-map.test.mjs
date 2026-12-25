// Error classification and JSON error response helpers.

import test from "node:test"
import assert from "node:assert/strict"

import {
  AUTH_EXPIRED,
  RISK_BLOCK,
  MODEL_ISSUE,
  CONTENT_FILTER_PATTERN,
  CONTENT_FILTER_HINT,
  RISK_BLOCK_HINT,
  UPSTREAM_RPC,
  UPSTREAM_RPC_HINT,
  classifyUpstreamError,
  errorResponse,
  signInExpiredResponse,
  modelUnavailableResponse,
  upstreamRpcResponse,
} from "../../src/pipeline/error-map.mjs"

test("classification: auth expiration by status or upstream code/text", () => {
  assert.equal(classifyUpstreamError(401, ""), "auth_expired")
  assert.equal(classifyUpstreamError(401, "anything"), "auth_expired")
  assert.equal(classifyUpstreamError(400, '{"code":4100403}'), "auth_expired")
  assert.equal(classifyUpstreamError(400, "登录态过期，请重新登录"), "auth_expired")
  assert.equal(classifyUpstreamError(400, "未登录"), "auth_expired")
  assert.equal(AUTH_EXPIRED.test("4100403"), true)
})

test("classification: risk block takes precedence over model/403 paths", () => {
  assert.equal(classifyUpstreamError(403, '{"code":4100404,"msg":"请求被风控拦截"}'), "risk_blocked")
  assert.equal(classifyUpstreamError(403, "风控拦截"), "risk_blocked")
  assert.equal(classifyUpstreamError(500, "4100404"), "risk_blocked")
  assert.equal(RISK_BLOCK.test("4100404"), true)
})

test("classification: model unavailability by status, upstream codes and phrases", () => {
  assert.equal(classifyUpstreamError(404, ""), "model_unavailable")
  assert.equal(classifyUpstreamError(404, "not found"), "model_unavailable")
  assert.equal(classifyUpstreamError(400, '{"code":4130001,"msg":"invalid request"}'), "model_unavailable")
  assert.equal(classifyUpstreamError(400, '{"code":4100402}'), "model_unavailable")
  assert.equal(classifyUpstreamError(400, "无效模型id: xxx"), "model_unavailable")
  assert.equal(classifyUpstreamError(400, "model does not exist"), "model_unavailable")
  assert.equal(classifyUpstreamError(400, "no such model"), "model_unavailable")
  assert.equal(classifyUpstreamError(400, "该模型不存在"), "model_unavailable")
  assert.equal(classifyUpstreamError(400, "模型未开通"), "model_unavailable")
  assert.equal(classifyUpstreamError(400, "model foo not allowed"), "model_unavailable")
  assert.equal(MODEL_ISSUE.test("4130001"), true)
})

test("classification: 403 content filter only with status 403 and filter wording", () => {
  assert.equal(classifyUpstreamError(403, '{"code":403,"msg":"非法请求","type":"permission_error"}'), "content_filtered")
  assert.equal(classifyUpstreamError(403, "permission_error"), "content_filtered")
  assert.equal(classifyUpstreamError(403, "forbidden"), "passthrough")
  assert.equal(classifyUpstreamError(400, "非法请求"), "passthrough")
  assert.equal(CONTENT_FILTER_PATTERN.test("非法请求"), true)
  assert.equal(CONTENT_FILTER_PATTERN.test("permission_error"), true)
})

test("classification: everything else passes through", () => {
  const cases = [
    [429, "rate limited"],
    [500, '{"code":500,"msg":"boom"}'],
    [503, "service unavailable"],
    [502, "<html>bad gateway</html>"],
    [400, "invalid parameter"],
    [403, ""],
    [200, ""],
  ]
  for (const [status, text] of cases) {
    assert.equal(classifyUpstreamError(status, text), "passthrough", `${status} ${text}`)
  }
})

test("classification: upstream RPC 5104002 is its own non-risk, non-auth category", () => {
  const rpcBody = JSON.stringify({ code: 5104002, msg: "服务端依赖RPC接口报错:RPC调用报错" })
  assert.equal(classifyUpstreamError(500, rpcBody), "upstream_rpc")
  assert.equal(classifyUpstreamError(500, "服务端依赖RPC接口报错"), "upstream_rpc")
  assert.equal(classifyUpstreamError(500, "RPC调用报错"), "upstream_rpc")
  assert.equal(classifyUpstreamError(500, "5104002"), "upstream_rpc")
  assert.equal(UPSTREAM_RPC.test("5104002"), true)
  assert.equal(UPSTREAM_RPC.test("5001"), false)
})

test("classification: existing auth, risk, model and filter priorities stay ahead of RPC wording", () => {
  assert.equal(classifyUpstreamError(401, "5104002"), "auth_expired")
  assert.equal(classifyUpstreamError(403, "4100404 风控拦截 5104002"), "risk_blocked")
  assert.equal(classifyUpstreamError(404, "5104002"), "model_unavailable")
  assert.equal(classifyUpstreamError(403, "非法请求 permission_error 5104002"), "content_filtered")
})

test("upstreamRpcResponse keeps the upstream status, readable hint and original body excerpt", async () => {
  const raw = JSON.stringify({ code: 5104002, msg: "服务端依赖RPC接口报错:RPC调用报错" })
  const res = upstreamRpcResponse(500, raw)
  assert.equal(res.status, 500)
  assert.equal(res.headers.get("content-type"), "application/json")
  const body = await res.json()
  assert.equal(body.error.type, "upstream_error")
  assert.equal(body.error.code, "upstream_rpc")
  assert.match(body.error.message, /5104002/)
  assert.match(body.error.message, /RPC/)
  assert.ok(body.error.message.includes(raw), "original upstream body is preserved in the message")
  assert.equal(upstreamRpcResponse(502, "x").status, 502)
  assert.equal(upstreamRpcResponse(0, "x").status, 500)
  const long = "z".repeat(1500)
  const message = (await upstreamRpcResponse(500, long).json()).error.message
  assert.ok(message.includes("z".repeat(1000)))
  assert.ok(!message.includes("z".repeat(1001)))
  assert.match(UPSTREAM_RPC_HINT, /5104002/)
  assert.match(UPSTREAM_RPC_HINT, /非流式/)
})

test("errorResponse builds the uniform JSON error envelope", async () => {
  const res = errorResponse(418, "teapot", "short and stout", { "x-extra": "1" })
  assert.equal(res.status, 418)
  assert.equal(res.headers.get("content-type"), "application/json")
  assert.equal(res.headers.get("x-extra"), "1")
  assert.deepEqual(await res.json(), {
    error: { type: "upstream_error", code: "teapot", message: "short and stout" },
  })
})

test("signInExpiredResponse: 401 with the sign-in expired marker", async () => {
  const res = signInExpiredResponse()
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
  assert.equal(res.headers.get("content-type"), "application/json")
  const body = await res.json()
  assert.equal(body.error.type, "upstream_error")
  assert.equal(body.error.code, "sign_in_expired")
  assert.match(body.error.message, /登录态已过期/)
  const custom = await signInExpiredResponse("custom message").json()
  assert.equal(custom.error.message, "custom message")
})

test("modelUnavailableResponse: 404 with id trimming, re-selection guidance and example model", async () => {
  const longId = "m".repeat(300)
  const res = modelUnavailableResponse(longId, "deepseek-v4.1-flash-1214")
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.equal(body.error.type, "upstream_error")
  assert.equal(body.error.code, "model_unavailable")
  assert.ok(body.error.message.includes("m".repeat(120)))
  assert.ok(!body.error.message.includes("m".repeat(121)), "id is truncated to 120 chars")
  assert.match(body.error.message, /持续不可用/)
  assert.match(body.error.message, /重新选择/)
  assert.match(body.error.message, /真实模型名/)
  assert.match(body.error.message, /deepseek-v4\.1-flash-1214/)
})

test("hint texts mention the diagnostic anchors", () => {
  assert.match(CONTENT_FILTER_HINT, /非法请求/)
  assert.match(CONTENT_FILTER_HINT, /不是密钥或登录问题/)
  assert.match(CONTENT_FILTER_HINT, /QQ 群 451129479/)
  assert.match(RISK_BLOCK_HINT, /设备指纹/)
  assert.match(RISK_BLOCK_HINT, /出口/)
  assert.match(RISK_BLOCK_HINT, /换账号没用/)
  assert.match(RISK_BLOCK_HINT, /多个账号/)
  assert.ok(!/\d+\s*个账号/.test(RISK_BLOCK_HINT), "账号数量不能写死成固定数字")
})
