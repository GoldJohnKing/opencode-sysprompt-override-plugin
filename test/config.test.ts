import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from "node:fs"
import { join } from "node:path"
import * as os from "node:os"
import { tmpdir } from "node:os"
import { loadConfigIfChanged, resolvePromptText, clearCache, hookKinds, deliveryOf } from "../src/config"

let tmp: string
let opencodeDir: string
let configPath: string
// An empty sandbox standing in for the user's home dir, so the global config
// candidates (~/.config/opencode, ~/.opencode) can't leak a real config on a
// developer's machine. The fallback chain still runs — it just finds nothing.
let fakeHome: string
let homedirSpy: ReturnType<typeof spyOn>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "config-test-"))
  fakeHome = mkdtempSync(join(tmpdir(), "config-test-home-"))
  homedirSpy = spyOn(os, "homedir").mockReturnValue(fakeHome)
  opencodeDir = join(tmp, ".opencode")
  mkdirSync(opencodeDir, { recursive: true })
  configPath = join(opencodeDir, "system-prompts.json")
  clearCache()
  delete process.env.OPENCODE_SYSTEM_PROMPT_CONFIG
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
  homedirSpy.mockRestore()
  clearCache()
  delete process.env.OPENCODE_SYSTEM_PROMPT_CONFIG
})

describe("loadConfigIfChanged", () => {
  it("returns null when no config file exists", () => {
    expect(loadConfigIfChanged(tmp)).toBeNull()
  })

  it("loads a valid config", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: { modelID: "qwen3-coder" }, mode: "replace", prompt: "p" }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded).not.toBeNull()
    expect(loaded!.parsedRules.length).toBe(1)
    expect(loaded!.parsedRules[0]!.mode).toBe("replace")
    expect(loaded!.errors.length).toBe(0)
  })

  it("returns the cached config when mtime is unchanged", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [] }))
    const first = loadConfigIfChanged(tmp)
    const second = loadConfigIfChanged(tmp)
    expect(second).toBe(first) // same reference
  })

  it("re-reads when mtime changes", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [] }))
    const first = loadConfigIfChanged(tmp)
    // Write new content then bump mtime forward so it's guaranteed to differ
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "append", prompt: "x" }],
    }))
    const future = new Date(Date.now() + 5000)
    utimesSync(configPath, future, future)
    const second = loadConfigIfChanged(tmp)
    expect(second).not.toBe(first)
    expect(second!.parsedRules.length).toBe(1)
  })

  it("captures malformed JSON as a config-malformed error", () => {
    writeFileSync(configPath, "{ not valid json")
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded).not.toBeNull()
    expect(loaded!.errors[0]!.code).toBe("config-malformed")
    expect(loaded!.parsedRules.length).toBe(0)
  })

  it("captures rule-invalid for rule with both prompt and promptFile", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "append", prompt: "x", promptFile: "y" }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.errors.length).toBe(1)
    expect(loaded!.errors[0]!.code).toBe("rule-invalid")
    expect(loaded!.errors[0]!.ruleIndex).toBe(0)
  })

  it("captures rule-invalid for unknown mode", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "blast", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.errors[0]!.code).toBe("rule-invalid")
  })

  it("captures rule-invalid for scalar match (e.g. \"match\": \"qwen*\")", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: "qwen*", mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.errors[0]!.code).toBe("rule-invalid")
    expect(loaded!.errors[0]!.message).toContain("match")
  })

  it("captures rule-invalid for array match", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: ["qwen"], mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.errors[0]!.code).toBe("rule-invalid")
  })

  it("captures rule-invalid for non-string modelID", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [{ match: { modelID: 5 }, mode: "append", prompt: "A" }] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
    expect(loaded.errors[0]!.message).toContain("match.modelID must be a string")
    expect(loaded.parsedRules.length).toBe(0)
    expect(loaded.entryKeys.size).toBe(0)
  })

  it("captures rule-invalid for non-string providerIDGlob", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [{ match: { providerIDGlob: ["openrouter"] }, mode: "append", prompt: "A" }] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
    expect(loaded.errors[0]!.message).toContain("match.providerIDGlob must be a string")
    expect(loaded.parsedRules.length).toBe(0)
  })

  it("captures rule-invalid for unknown position", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "append", position: "middle", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.errors[0]!.code).toBe("rule-invalid")
    expect(loaded!.errors[0]!.message).toContain("position")
  })

  it("parses default rule when present", () => {
    writeFileSync(configPath, JSON.stringify({
      default: { mode: "append", prompt: "fallback" },
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.parsedDefault).not.toBeNull()
    expect(loaded!.parsedDefault!.prompt).toBe("fallback")
  })

  it("parses inline prompts containing // and https:// safely", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{
        mode: "replace",
        prompt: "Visit https://example.com or use // for comments in code. /* like this */",
      }],
    }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.errors.length).toBe(0)
    expect(loaded!.parsedRules[0]!.prompt).toContain("https://example.com")
  })

  it("respects OPENCODE_SYSTEM_PROMPT_CONFIG env var", () => {
    const altPath = join(tmp, "alt-config.json")
    writeFileSync(altPath, JSON.stringify({ rules: [{ mode: "append", prompt: "alt" }] }))
    process.env.OPENCODE_SYSTEM_PROMPT_CONFIG = altPath
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.path).toBe(altPath)
    expect(loaded!.parsedRules[0]!.prompt).toBe("alt")
  })

  it("computes logPath relative to the config directory", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [] }))
    const loaded = loadConfigIfChanged(tmp)
    expect(loaded!.logPath).toBe(join(opencodeDir, "system-prompt-override.log"))
  })

  it("entryKeys maps each rule index to its entry key", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [
      { match: { providerID: "openrouter", modelID: "qwen3-coder" }, mode: "append", prompt: "A" },
      { match: {}, mode: "append", prompt: "B" },
    ] }))
    expect(loadConfigIfChanged(tmp)!.entryKeys).toEqual(
      new Map([[0, "sysprompt-override.openrouter.qwen3-coder"], [1, "sysprompt-override"]]),
    )
  })

  it("entryKeys is empty when the config is malformed", () => {
    writeFileSync(configPath, "{ broken json")
    expect(loadConfigIfChanged(tmp)!.entryKeys.size).toBe(0)
  })
})

describe("resolvePromptText", () => {
  it("returns inline prompt", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "append", prompt: "hello" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(resolvePromptText(loaded.parsedRules[0]!, loaded.dir)).toBe("hello")
  })

  it("reads promptFile relative to config dir", () => {
    const promptPath = join(opencodeDir, "p.md")
    writeFileSync(promptPath, "from file")
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "append", promptFile: "./p.md" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(resolvePromptText(loaded.parsedRules[0]!, loaded.dir)).toBe("from file")
  })

  it("throws when promptFile is missing", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ mode: "append", promptFile: "./nope.md" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(() => resolvePromptText(loaded.parsedRules[0]!, loaded.dir)).toThrow()
  })
})

describe("hooks field", () => {
  it("valid hooks array is parsed", () => {
    writeFileSync(configPath, JSON.stringify({ hooks: ["context", "generate"], rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors.length).toBe(0)
    expect(hookKinds(loaded.cfg)).toEqual(["context", "generate"])
  })

  it("captures hooks-invalid and falls back to context", () => {
    writeFileSync(configPath, JSON.stringify({ hooks: ["context", "nonsense"], rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("hooks-invalid")
    expect(hookKinds(loaded.cfg)).toEqual(["context"])
  })

  it("non-array hooks is invalid", () => {
    writeFileSync(configPath, JSON.stringify({ hooks: "context", rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("hooks-invalid")
  })

  it("absent hooks defaults to context", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(hookKinds(loaded.cfg)).toEqual(["context"])
  })

  it("empty hooks array is kept and means no hooks", () => {
    writeFileSync(configPath, JSON.stringify({ hooks: [], rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors.length).toBe(0)
    expect(hookKinds(loaded.cfg)).toEqual([])
  })

  it("captures rule-invalid for non-string agent", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: { agent: ["build", "plan"] }, mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
    expect(loaded.errors[0]!.message).toContain("agent")
  })

  it("captures rule-invalid for non-string agentGlob", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: { agentGlob: 42 }, mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
    expect(loaded.errors[0]!.message).toContain("agentGlob")
  })

  it("non-string variant is rule-invalid", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: { variant: 3 }, mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
    expect(loaded.errors[0]!.message).toContain("variant")
  })

  it("scalar except is rule-invalid", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ except: "nope", mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
    expect(loaded.errors[0]!.message).toContain("except")
  })

  it("non-string except agent is rule-invalid", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ except: { agent: ["build"] }, mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("rule-invalid")
  })

  it("valid except is compiled onto the rule", () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: { providerID: "p" }, except: { modelID: "m", variant: "max" }, mode: "append", prompt: "x" }],
    }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors.length).toBe(0)
    expect(loaded.parsedRules[0]!.except).toBeDefined()
    expect(loaded.parsedRules[0]!.except!.modelID).toBe("m")
    expect(loaded.parsedRules[0]!.except!.variant).toBe("max")
  })

  it("caches per config path: alternating projects do not thrash the cache", () => {
    const tmpA = mkdtempSync(join(tmpdir(), "config-test-a-"))
    const tmpB = mkdtempSync(join(tmpdir(), "config-test-b-"))
    try {
      mkdirSync(join(tmpA, ".opencode"), { recursive: true })
      mkdirSync(join(tmpB, ".opencode"), { recursive: true })
      writeFileSync(join(tmpA, ".opencode", "system-prompts.json"), JSON.stringify({ rules: [{ mode: "append", prompt: "a" }] }))
      writeFileSync(join(tmpB, ".opencode", "system-prompts.json"), JSON.stringify({ rules: [{ mode: "append", prompt: "b" }] }))
      clearCache()
      const a1 = loadConfigIfChanged(tmpA)
      const b1 = loadConfigIfChanged(tmpB)
      const a2 = loadConfigIfChanged(tmpA)
      // the interleaved B load must not evict A's cached entry
      expect(a2).toBe(a1)
      expect(b1).not.toBe(a1)
    } finally {
      rmSync(tmpA, { recursive: true, force: true })
      rmSync(tmpB, { recursive: true, force: true })
    }
  })
})

describe("delivery field", () => {
  it("absent delivery defaults to entry", () => {
    writeFileSync(configPath, JSON.stringify({ rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors.length).toBe(0)
    expect(deliveryOf(loaded.cfg)).toBe("entry")
  })

  it("explicit system and entry pass through", () => {
    writeFileSync(configPath, JSON.stringify({ delivery: "system", rules: [] }))
    expect(deliveryOf(loadConfigIfChanged(tmp)!.cfg)).toBe("system")
    writeFileSync(configPath, JSON.stringify({ delivery: "entry", rules: [] }))
    expect(deliveryOf(loadConfigIfChanged(tmp)!.cfg)).toBe("entry")
  })

  it("invalid delivery is reported and falls back to entry", () => {
    writeFileSync(configPath, JSON.stringify({ delivery: "carrier-pigeon", rules: [] }))
    const loaded = loadConfigIfChanged(tmp)!
    expect(loaded.errors[0]!.code).toBe("delivery-invalid")
    expect(deliveryOf(loaded.cfg)).toBe("entry")
  })
})
