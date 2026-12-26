import { describe, it, expect } from "bun:test"
import { assignEntryKeys, baseEntryKey, DEFAULT_ENTRY_KEY, ownsEntryKey, sanitizeSegment } from "../src/entry-key"
import type { ParsedRule, Rule } from "../src/types"

const r = (raw: Rule, index = 0): ParsedRule => ({ raw, index } as ParsedRule)
const base = (match?: Rule["match"]) => baseEntryKey(r({ match, mode: "append", prompt: "x" }))
const file = (name: string, match: Rule["match"], index: number) =>
  r({ match, mode: "append", promptFile: `/etc/prompts/${name}` }, index)
const inline = (match: Rule["match"], index: number) => r({ match, mode: "append", prompt: "x" }, index)

describe("sanitizeSegment", () => {
  it("lowercases and keeps allowed characters", () => {
    expect(sanitizeSegment("GLM-5.4_high")).toBe("glm-5.4_high")
  })

  it("replaces each run of disallowed characters with one dash", () => {
    expect(sanitizeSegment("anthropic/claude-sonnet-4.5")).toBe("anthropic-claude-sonnet-4.5")
    expect(sanitizeSegment("a  b:c")).toBe("a-b-c")
  })

  it("returns an empty string when no letter or digit remains", () => {
    expect(sanitizeSegment("中文")).toBe("")
    expect(sanitizeSegment("###")).toBe("")
  })
})

describe("baseEntryKey", () => {
  it("is the bare stem when the rule sets no match field", () => {
    expect(base(undefined)).toBe("sysprompt-override")
    expect(base({})).toBe("sysprompt-override")
  })

  it("joins provider, model, variant, and agent segments", () => {
    expect(base({ providerID: "zhipuai-coding-plan", modelID: "glm-5.4", variant: "high" })).toBe(
      "sysprompt-override.zhipuai-coding-plan.glm-5.4_high",
    )
    expect(base({ providerID: "zhipuai-coding-plan", modelID: "glm-5.4", variant: "high", agent: "review" })).toBe(
      "sysprompt-override.zhipuai-coding-plan.glm-5.4_high.review",
    )
  })

  it("shows only the fields the rule sets", () => {
    expect(base({ providerID: "anthropic", agent: "build" })).toBe("sysprompt-override.anthropic.build")
    expect(base({ modelID: "glm-5.4", agent: "build" })).toBe("sysprompt-override.glm-5.4.build")
    expect(base({ providerID: "anthropic", variant: "high" })).toBe("sysprompt-override.anthropic.high")
  })

  it("shows glob wildcards as any", () => {
    expect(base({ modelIDGlob: "glm-*" })).toBe("sysprompt-override.glm-any")
    expect(base({ modelIDGlob: "*-coder" })).toBe("sysprompt-override.any-coder")
    expect(base({ modelIDGlob: "glm-5.?" })).toBe("sysprompt-override.glm-5.any")
  })

  it("separates a wildcard from a touching letter or digit", () => {
    expect(base({ modelIDGlob: "qwen*" })).toBe("sysprompt-override.qwen-any")
    expect(base({ modelIDGlob: "gpt??4" })).toBe("sysprompt-override.gpt-any-4")
  })

  it("shows each glob field with any", () => {
    expect(base({ providerIDGlob: "open*" })).toBe("sysprompt-override.open-any")
    expect(base({ modelID: "glm-5.4", variantGlob: "h*" })).toBe("sysprompt-override.glm-5.4_h-any")
    expect(base({ agentGlob: "rev*" })).toBe("sysprompt-override.rev-any")
  })

  it("joins a lone variant with a dot", () => {
    expect(base({ variant: "high" })).toBe("sysprompt-override.high")
  })

  it("drops a glob value made of wildcards only", () => {
    expect(base({ modelIDGlob: "*" })).toBe("sysprompt-override")
    expect(base({ providerID: "openrouter", modelIDGlob: "*" })).toBe("sysprompt-override.openrouter")
  })

  it("prefers the exact value when a field sets both exact and glob", () => {
    expect(base({ modelID: "glm-5.4", modelIDGlob: "glm-*" })).toBe("sysprompt-override.glm-5.4")
  })

  it("sanitizes every segment and drops a segment with no letter or digit", () => {
    expect(base({ providerID: "ZhipuAI", modelID: "GLM/5.4" })).toBe("sysprompt-override.zhipuai.glm-5.4")
    expect(base({ agent: "中文" })).toBe("sysprompt-override")
  })

  it("ignores except", () => {
    expect(baseEntryKey(r({ match: { providerID: "openrouter" }, except: { variant: "high" }, mode: "append", prompt: "x" }))).toBe(
      "sysprompt-override.openrouter",
    )
  })

  it("ignores non-string match values", () => {
    expect(base({ modelID: 5 as unknown as string, providerID: "openrouter" })).toBe("sysprompt-override.openrouter")
  })

  it("produces keys that pass the OpenCode key pattern", () => {
    const nasty = [
      { providerID: "ZhipuAI/Coding Plan", modelID: "GLM/5.4", variant: "High", agent: "评审" },
      { modelIDGlob: "**", agentGlob: "?" },
      { providerIDGlob: "*-coder", modelIDGlob: "GLM-*" },
    ]
    for (const match of nasty) expect(base(match)).toMatch(/^[a-z0-9][a-z0-9._-]*$/)
  })
})

describe("assignEntryKeys", () => {
  it("returns the base key when no other rule shares it", () => {
    const rules = [file("a.md", { providerID: "openrouter" }, 0), inline({ agent: "build" }, 1), inline({}, 2)]
    expect(assignEntryKeys(rules)).toEqual(
      new Map([[0, "sysprompt-override.openrouter"], [1, "sysprompt-override.build"], [2, "sysprompt-override"]]),
    )
  })

  it("appends the sanitized file name to each file rule in a collision group", () => {
    const rules = [file("a.md", { modelID: "qwen3-coder" }, 0), file("Style Guide.md", { modelID: "qwen3-coder" }, 1)]
    expect(assignEntryKeys(rules)).toEqual(
      new Map([[0, "sysprompt-override.qwen3-coder.a.md"], [1, "sysprompt-override.qwen3-coder.style-guide.md"]]),
    )
  })

  it("appends inline-<index> to each inline rule in a collision group", () => {
    const rules = [inline({ modelID: "qwen3-coder" }, 3), file("a.md", { modelID: "qwen3-coder" }, 4)]
    expect(assignEntryKeys(rules)).toEqual(
      new Map([[3, "sysprompt-override.qwen3-coder.inline-3"], [4, "sysprompt-override.qwen3-coder.a.md"]]),
    )
  })

  it("appends the index again when two keys in a group are still equal", () => {
    const rules = [file("a.md", { modelID: "qwen3-coder" }, 0), file("a.md", { modelID: "qwen3-coder" }, 1)]
    expect(assignEntryKeys(rules)).toEqual(
      new Map([[0, "sysprompt-override.qwen3-coder.a.md.0"], [1, "sysprompt-override.qwen3-coder.a.md.1"]]),
    )
  })

  it("falls back to the index when the sanitized file name is empty", () => {
    const rules = [file("评审", { modelID: "qwen3-coder" }, 0), file("a.md", { modelID: "qwen3-coder" }, 1)]
    expect(assignEntryKeys(rules)).toEqual(
      new Map([[0, "sysprompt-override.qwen3-coder.0"], [1, "sysprompt-override.qwen3-coder.a.md"]]),
    )
  })

  it("uses the file name of a Windows-style promptFile path", () => {
    const rules = [
      r({ match: { modelID: "qwen3-coder" }, mode: "append", promptFile: "C:\\prompts\\a.md" }, 0),
      file("b.md", { modelID: "qwen3-coder" }, 1),
    ]
    expect(assignEntryKeys(rules).get(0)).toBe("sysprompt-override.qwen3-coder.a.md")
  })

  it("keeps final keys unique when a discriminated key equals another group's base key", () => {
    const rules = [
      file("a.md", { modelID: "qwen3-coder" }, 0),
      inline({ modelID: "qwen3-coder" }, 1),
      file("agent.md", { modelID: "qwen3-coder", agent: "a.md" }, 2),
    ]
    const keys = [...assignEntryKeys(rules).values()]
    expect(new Set(keys).size).toBe(3)
    expect(keys).toEqual([
      "sysprompt-override.qwen3-coder.a.md",
      "sysprompt-override.qwen3-coder.inline-1",
      "sysprompt-override.qwen3-coder.a.md.2",
    ])
  })

  it("keeps final keys unique when an index suffix equals another rule's key", () => {
    const rules = [
      file("a.md", { modelID: "x" }, 0),
      file("a.md", { modelID: "x" }, 1),
      file("a.md.0", { modelID: "x" }, 2),
    ]
    const keys = [...assignEntryKeys(rules).values()]
    expect(new Set(keys).size).toBe(3)
    for (const key of keys) expect(key).toMatch(/^[a-z0-9][a-z0-9._-]*$/)
  })

  it("keeps the default key constant", () => {
    expect(DEFAULT_ENTRY_KEY).toBe("sysprompt-override.default")
  })
})

describe("ownsEntryKey", () => {
  it("accepts the stem, a stem with a suffix, and a legacy index key", () => {
    expect(ownsEntryKey("sysprompt-override")).toBe(true)
    expect(ownsEntryKey("sysprompt-override.openrouter")).toBe(true)
    expect(ownsEntryKey("sysprompt-override.0")).toBe(true)
  })

  it("rejects other keys and near misses", () => {
    expect(ownsEntryKey("other-source")).toBe(false)
    expect(ownsEntryKey("sysprompt-overridee")).toBe(false)
    expect(ownsEntryKey("xsysprompt-override")).toBe(false)
  })
})
