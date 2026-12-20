import { describe, it, expect } from "bun:test"
import { compileMatch, matches } from "../src/match"
import type { ParsedRule, ModelLike } from "../src/types"

function makeRule(matchSpec: Parameters<typeof compileMatch>[0]): ParsedRule {
  return {
    raw: { mode: "append" },
    index: 0,
    match: compileMatch(matchSpec),
    mode: "append",
    position: "end",
  }
}

const qwen: ModelLike = { providerID: "openrouter", id: "qwen3-coder" }
const claude: ModelLike = { providerID: "anthropic", id: "claude-sonnet-4-6" }

describe("matches", () => {
  it("empty match matches every model", () => {
    expect(matches(makeRule(undefined), qwen)).toBe(true)
    expect(matches(makeRule({}), claude)).toBe(true)
  })

  it("exact providerID matches", () => {
    const r = makeRule({ providerID: "anthropic" })
    expect(matches(r, claude)).toBe(true)
    expect(matches(r, qwen)).toBe(false)
  })

  it("exact modelID matches model.id (not modelID)", () => {
    const r = makeRule({ modelID: "qwen3-coder" })
    expect(matches(r, qwen)).toBe(true)
    expect(matches(r, claude)).toBe(false)
  })

  it("providerIDGlob matches via glob", () => {
    const r = makeRule({ providerIDGlob: "open*" })
    expect(matches(r, qwen)).toBe(true)
    expect(matches(r, claude)).toBe(false)
  })

  it("modelIDGlob matches via glob", () => {
    const r = makeRule({ modelIDGlob: "qwen*" })
    expect(matches(r, qwen)).toBe(true)
    expect(matches(r, claude)).toBe(false)
  })

  it("multiple fields AND together", () => {
    const r = makeRule({ providerID: "openrouter", modelIDGlob: "qwen*" })
    expect(matches(r, qwen)).toBe(true)
    expect(matches(r, { providerID: "openrouter", id: "claude-3" })).toBe(false)
    expect(matches(r, { providerID: "other", id: "qwen3-coder" })).toBe(false)
  })

  it("exact and glob on the same field both must match if both set", () => {
    const r = makeRule({ providerID: "openrouter", providerIDGlob: "open*" })
    expect(matches(r, qwen)).toBe(true)
    const r2 = makeRule({ providerID: "openrouter", providerIDGlob: "anthropic*" })
    expect(matches(r2, qwen)).toBe(false)
  })
})

describe("agent matching", () => {
  const build: ModelLike = { providerID: "openrouter", id: "qwen3-coder" }

  it("exact agent matches", () => {
    const r = makeRule({ agent: "build" })
    expect(matches(r, build, "build")).toBe(true)
    expect(matches(r, build, "explore")).toBe(false)
  })

  it("agentGlob matches via glob", () => {
    const r = makeRule({ agentGlob: "b*" })
    expect(matches(r, build, "build")).toBe(true)
    expect(matches(r, build, "explore")).toBe(false)
  })

  it("agent combines with model fields by AND", () => {
    const r = makeRule({ modelID: "qwen3-coder", agent: "build" })
    expect(matches(r, build, "build")).toBe(true)
    expect(matches(r, build, "explore")).toBe(false)
    expect(matches(r, { providerID: "openrouter", id: "other" }, "build")).toBe(false)
  })

  it("agent-set rule never matches when agent is undefined", () => {
    const r = makeRule({ agent: "build" })
    expect(matches(r, build, undefined)).toBe(false)
  })

  it("rule without agent fields matches when agent is undefined", () => {
    const r = makeRule({ modelIDGlob: "qwen*" })
    expect(matches(r, build, undefined)).toBe(true)
  })
})

describe("variant matching", () => {
  const max: ModelLike = { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" }
  const high: ModelLike = { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "high" }
  const plain: ModelLike = { providerID: "zhipuai-coding-plan", id: "glm-5.4" }

  it("exact variant matches only that variant", () => {
    const r = makeRule({ modelID: "glm-5.4", variant: "max" })
    expect(matches(r, max)).toBe(true)
    expect(matches(r, high)).toBe(false)
  })

  it("variantGlob matches via glob", () => {
    const r = makeRule({ variantGlob: "m*" })
    expect(matches(r, max)).toBe(true)
    expect(matches(r, high)).toBe(false)
  })

  it("variant-set rule never matches a variant-less model", () => {
    const r = makeRule({ variant: "max" })
    expect(matches(r, plain)).toBe(false)
  })

  it("rule without variant fields matches any variant and none", () => {
    const r = makeRule({ modelID: "glm-5.4" })
    expect(matches(r, max)).toBe(true)
    expect(matches(r, plain)).toBe(true)
  })
})

describe("except matching", () => {
  const max: ModelLike = { providerID: "zhipuai-coding-plan", id: "glm-5.4", variant: "max" }
  const other: ModelLike = { providerID: "zhipuai-coding-plan", id: "glm-5.3", variant: "high" }

  it("except excludes what it matches and keeps the rest", () => {
    const r = { ...makeRule({ providerID: "zhipuai-coding-plan" }), except: compileMatch({ modelID: "glm-5.4", variant: "max" }) }
    expect(matches(r, max)).toBe(false)
    expect(matches(r, other)).toBe(true)
  })

  it("empty except object is no exclusion", () => {
    const r = { ...makeRule({}), except: compileMatch({}) }
    expect(matches(r, max)).toBe(true)
  })

  it("absent except is no exclusion", () => {
    const r = makeRule({ providerID: "zhipuai-coding-plan" })
    expect(matches(r, max)).toBe(true)
  })

  it("except can use agent fields", () => {
    const r = { ...makeRule({}), except: compileMatch({ agent: "build" }) }
    expect(matches(r, max, "build")).toBe(false)
    expect(matches(r, max, "explore")).toBe(true)
  })

  it("except without variant excludes every variant of the model", () => {
    const r = { ...makeRule({ providerID: "zhipuai-coding-plan" }), except: compileMatch({ modelID: "glm-5.4" }) }
    expect(matches(r, max)).toBe(false)
    expect(matches(r, other)).toBe(true)
  })
})
