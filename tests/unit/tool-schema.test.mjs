// Tool schema normalization: recursive type:"object" insertion.

import test from "node:test"
import assert from "node:assert/strict"

import { withObjectType, normalizeTools } from "../../src/pipeline/tool-schema.mjs"

const BASH = {
  type: "function",
  function: {
    name: "bash",
    description: "run",
    parameters: {
      additionalProperties: false,
      properties: {
        command: { type: "string" },
        description: { type: "string" },
        idle_seconds: { maximum: 900, minimum: 1, type: "integer" },
      },
      required: ["command", "description"],
    },
  },
}

test("withObjectType adds type:object when parameters has properties but no type", () => {
  const out = withObjectType(BASH.function.parameters)
  assert.notEqual(out, BASH.function.parameters)
  assert.equal(out.type, "object")
  assert.equal(out.additionalProperties, false)
  assert.deepEqual(out.required, ["command", "description"])
  assert.equal(out.properties.command.type, "string")
  assert.equal(BASH.function.parameters.type, undefined, "input not mutated")
})

test("withObjectType recurses through nested properties, items, combinators and additionalProperties", () => {
  const schema = {
    properties: {
      opts: {
        properties: {
          level: { type: "integer" },
          nested: { properties: { deep: { properties: { x: { type: "string" } } } } },
        },
      },
      list: { type: "array", items: { properties: { x: { type: "string" } } } },
      tuple: { prefixItems: [{ properties: { a: { type: "string" } } }] },
      union: {
        anyOf: [
          { properties: { a: { type: "string" } } },
          { oneOf: [{ properties: { b: { type: "string" } } }] },
        ],
      },
      all: { allOf: [{ properties: { c: { type: "string" } } }] },
      map: { type: "object", additionalProperties: { properties: { v: { type: "number" } } } },
      cond: {
        if: { properties: { flag: { type: "boolean" } } },
        then: { properties: { yes: { type: "string" } } },
        else: { properties: { no: { type: "string" } } },
        not: { properties: { neg: { type: "string" } } },
      },
    },
  }
  const out = withObjectType(schema)
  assert.equal(out.type, "object")
  assert.equal(out.properties.opts.type, "object")
  assert.equal(out.properties.opts.properties.nested.type, "object")
  assert.equal(out.properties.opts.properties.nested.properties.deep.type, "object")
  assert.equal(out.properties.list.type, "array")
  assert.equal(out.properties.list.items.type, "object")
  assert.equal(out.properties.tuple.prefixItems[0].type, "object")
  assert.equal(out.properties.union.anyOf[0].type, "object")
  assert.equal(out.properties.union.anyOf[1].oneOf[0].type, "object")
  assert.equal(out.properties.all.allOf[0].type, "object")
  assert.equal(out.properties.map.additionalProperties.type, "object")
  assert.equal(out.properties.cond.if.type, "object")
  assert.equal(out.properties.cond.then.type, "object")
  assert.equal(out.properties.cond.else.type, "object")
  assert.equal(out.properties.cond.not.type, "object")
})

test("withObjectType does not invent type on non-object schemas or add it when already present", () => {
  const typed = { type: "object", properties: { a: { type: "string" } } }
  assert.equal(withObjectType(typed), typed)
  const enumOnly = { enum: ["a", "b"] }
  assert.equal(withObjectType(enumOnly), enumOnly)
  const noProps = { additionalProperties: false }
  assert.equal(withObjectType(noProps), noProps)
  const arr = [{ type: "string" }, { properties: { a: { type: "string" } } }]
  const out = withObjectType(arr)
  assert.notEqual(out, arr)
  assert.equal(out[0], arr[0])
  assert.equal(out[1].type, "object")
  assert.equal(withObjectType(null), null)
  assert.equal(withObjectType(undefined), undefined)
  assert.equal(withObjectType(false), false)
  assert.equal(withObjectType("x"), "x")
})

test("withObjectType returns the same reference when nested schemas are already compliant", () => {
  const schema = {
    type: "object",
    properties: { a: { type: "object", properties: { b: { type: "string" } } } },
    items: { type: "object", properties: {} },
  }
  assert.equal(withObjectType(schema), schema)
})

test("normalizeTools patches only tools with non-compliant parameters and preserves others", () => {
  const typed = { type: "function", function: { name: "x", parameters: { type: "object", properties: {} } } }
  const tools = [BASH, typed]
  const out = normalizeTools(tools)
  assert.notEqual(out, tools)
  assert.equal(out[0].function.parameters.type, "object")
  assert.equal(out[0].function.name, "bash")
  assert.equal(out[0].function.description, "run")
  assert.equal(out[1], typed, "compliant tool object kept by reference")
})

test("normalizeTools returns the original array when nothing changes and passes non-arrays through", () => {
  const tools = [{ type: "function", function: { name: "x", parameters: { type: "object", properties: {} } } }]
  assert.equal(normalizeTools(tools), tools)
  assert.equal(normalizeTools(undefined), undefined)
  assert.equal(normalizeTools(null), null)
  const noFn = [{ name: "freeform" }, null, "x"]
  assert.equal(normalizeTools(noFn), noFn)
  const noParams = [{ type: "function", function: { name: "noargs" } }]
  assert.equal(normalizeTools(noParams), noParams)
  const nonObject = [{ type: "function", function: "nope" }]
  assert.equal(normalizeTools(nonObject), nonObject)
})

test("normalizeTools leaves valid nested tool parameters untouched", () => {
  const tools = [{ function: { name: "t", parameters: { type: "object", properties: { a: { type: "number" } } } } }]
  assert.equal(normalizeTools(tools), tools)
  assert.deepEqual(normalizeTools(tools)[0].function.parameters.properties.a, { type: "number" })
})
