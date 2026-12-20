import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, utimesSync } from "node:fs"
import { join } from "node:path"
import * as os from "node:os"
import { tmpdir } from "node:os"
import { clearCache } from "../src/config"
import pluginDefault from "../src/index"

let tmp: string
let opencodeDir: string
let configPath: string
let logPath: string
let errSpy: ReturnType<typeof spyOn>
// Sandbox home so the plugin's global config candidates can't pick up a real
// ~/.config/opencode/system-prompts.json on a developer's machine.
let fakeHome: string
let homedirSpy: ReturnType<typeof spyOn>

function stderrLines(): string[] {
  return errSpy.mock.calls.map((c) => String(c[0]))
}

const qwen = { providerID: "openrouter", id: "qwen3-coder" }
const claude = { providerID: "anthropic", id: "claude-sonnet-4-6" }
const part = (text: string) => ({ type: "text", text })
const texts = (system: Array<{ text: string }>) => system.map((p) => p.text)

interface Handlers { [kind: string]: (event: any) => void | Promise<void> }

async function makeHarness(directory: string): Promise<{ handlers: Handlers; subscribed: string[] | null; cleanup: () => void }> {
  const handlers: Handlers = {}
  let subscribed: string[] | null = null
  const ctx = {
    location: { directory },
    options: {},
    event: {
      subscribe: (opts?: any) => {
        subscribed = opts?.types ?? null
        return (async function* () {})()
      },
    },
    session: {
      hook: async (kind: string, handler: (event: any) => void) => {
        handlers[kind] = handler
        return { dispose: async () => { delete handlers[kind] } }
      },
      get: async () => { throw new Error("no sessions in wiring harness") },
      instructions: {
        entry: {
          list: async () => [],
          put: async () => {},
          remove: async () => {},
        },
      },
    },
  } as any
  const cleanup = await pluginDefault.setup(ctx)
  return { handlers, subscribed, cleanup: cleanup ?? (() => {}) }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "integration-test-"))
  fakeHome = mkdtempSync(join(tmpdir(), "integration-test-home-"))
  homedirSpy = spyOn(os, "homedir").mockReturnValue(fakeHome)
  opencodeDir = join(tmp, ".opencode")
  mkdirSync(opencodeDir, { recursive: true })
  configPath = join(opencodeDir, "system-prompts.json")
  logPath = join(opencodeDir, "system-prompt-override.log")
  clearCache()
  delete process.env.OPENCODE_SYSTEM_PROMPT_CONFIG
  errSpy = spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
  homedirSpy.mockRestore()
  clearCache()
  errSpy.mockRestore()
})

describe("plugin end-to-end", () => {
  it("happy path: explicit qwen rule applies, default skipped", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      default: { mode: "append", prompt: "DEFAULT" },
      rules: [
        { match: { modelIDGlob: "qwen*" }, mode: "replace", prompt: "QWEN-OVERRIDE" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system).toEqual([part("QWEN-OVERRIDE")])
  })

  it("default fires when no explicit rule matched", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      default: { mode: "append", prompt: "DEFAULT" },
      rules: [
        { match: { modelIDGlob: "qwen*" }, mode: "replace", prompt: "QWEN" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: claude, agent: "build", system })
    expect(system).toEqual([part("original"), part("DEFAULT")])
  })

  it("replace then append: both apply in declared order", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [
        { match: { modelIDGlob: "qwen*" }, mode: "replace", prompt: "REPLACED" },
        { match: {}, mode: "append", prompt: "APPENDED" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system).toEqual([part("REPLACED"), part("APPENDED")])
  })

  it("fail-loud: missing promptFile injects error block and writes log", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [
        { match: { modelIDGlob: "qwen*" }, mode: "replace", promptFile: "./missing.md" },
        { match: {}, mode: "append", prompt: "VALID" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system[0]!.text).toContain("<SYSTEM POLICY ERROR")
    expect(texts(system)).toContain("VALID")
    expect(existsSync(logPath)).toBe(true)
    const entry = JSON.parse(readFileSync(logPath, "utf8").trim().split("\n")[0]!)
    expect(entry.code).toBe("promptfile-error")
    expect(entry.ruleIndex).toBe(0)
    // The same error is also surfaced to stderr as one structured line.
    const line = stderrLines().find((l) => l.includes("code=promptfile-error"))
    expect(line).toBeDefined()
    expect(line).toContain("[opencode-sysprompt-override] error")
    expect(line).toContain("ruleIndex=0")
    expect(line).toContain(`path=${configPath}`)
  })

  it("lenient: missing promptFile skips silently but still logs", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      lenient: true,
      rules: [
        { match: { modelIDGlob: "qwen*" }, mode: "replace", promptFile: "./missing.md" },
        { match: {}, mode: "append", prompt: "VALID" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system.some((p) => p.text.startsWith("<SYSTEM POLICY ERROR"))).toBe(false)
    expect(texts(system)).toContain("VALID")
    expect(existsSync(logPath)).toBe(true)
    // Lenient suppresses the block but NOT the stderr report.
    expect(stderrLines().some((l) => l.includes("code=promptfile-error"))).toBe(true)
  })

  it("malformed JSON after setup: fail-loud injects error block, no rules applied", async () => {
    // valid system-mode config at setup time, corrupted before the request
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [{ match: { modelIDGlob: "qwen*" }, mode: "replace", prompt: "X" }],
    }))
    const { handlers } = await makeHarness(tmp)
    writeFileSync(configPath, "{ not valid json")
    const future = new Date(Date.now() + 5000)
    utimesSync(configPath, future, future)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system[0]!.text).toContain("<SYSTEM POLICY ERROR")
    expect(system[0]!.text).toContain("config-malformed")
    // original is preserved at position 1
    expect(texts(system)).toContain("original")
    // and the config-malformed error reached stderr as a structured line
    expect(stderrLines().some((l) => l.includes("code=config-malformed"))).toBe(true)
  })

  it("default does not fire when an explicit rule matched but failed to resolve promptFile", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      lenient: true,  // suppress visible error block so we can assert cleanly on system
      default: { mode: "append", prompt: "DEFAULT-SHOULD-NOT-APPEAR" },
      rules: [
        { match: { modelIDGlob: "qwen*" }, mode: "replace", promptFile: "./missing.md" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(texts(system)).not.toContain("DEFAULT-SHOULD-NOT-APPEAR")
    expect(system).toEqual([part("original")])
  })

  it("no config file: entry mode wired and inert", async () => {
    const { handlers, subscribed } = await makeHarness(tmp)
    expect(subscribed).toEqual(["session.created", "session.model.selected", "session.agent.selected"])
    expect(Object.keys(handlers)).toEqual(["prompt"])
    // the prompt sync with no config makes no API calls and throws nothing
    await handlers["prompt"]!({ sessionID: "ses-none" })
  })

  it("old-style V1 config works unchanged", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      lenient: false,
      default: { mode: "append", prompt: "DEFAULT" },
      rules: [
        { match: { providerID: "openrouter", modelIDGlob: "qwen*" }, mode: "append", position: "end", prompt: "QWEN-RULE" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system).toEqual([part("original"), part("QWEN-RULE")])
    // claude matches no rule, so the default applies
    const system2 = [part("original")]
    await handlers["context"]!({ model: claude, agent: "build", system: system2 })
    expect(system2).toEqual([part("original"), part("DEFAULT")])
  })

  it("agent rule skips title requests", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [{ match: { agent: "build" }, mode: "append", prompt: "BUILD-ONLY" }],
    }))
    const { handlers } = await makeHarness(tmp)
    // the title hook carries no agent, so the agent-matched rule must not fire
    const titleSystem = [part("original")]
    await handlers["title"]!({ model: qwen, system: titleSystem })
    expect(titleSystem).toEqual([part("original")])
    // the context hook carries agent "build", so the rule fires
    const ctxSystem = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system: ctxSystem })
    expect(ctxSystem).toEqual([part("original"), part("BUILD-ONLY")])
  })

  it("hooks filtering: config hooks limits which kinds fire", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      hooks: ["generate"],
      rules: [{ match: {}, mode: "append", prompt: "GEN-ONLY" }],
    }))
    const { handlers } = await makeHarness(tmp)
    const ctxSystem = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system: ctxSystem })
    expect(ctxSystem).toEqual([part("original")])
    const genSystem = [part("original")]
    await handlers["generate"]!({ model: qwen, agent: "build", system: genSystem })
    expect(genSystem).toEqual([part("original"), part("GEN-ONLY")])
  })

  it("variant and except: max gets its rule, everything else under the provider gets the other", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [
        { match: { providerID: "openrouter", modelID: "qwen3-coder", variant: "max" }, mode: "append", prompt: "VARIANT-MAX" },
        { match: { providerID: "openrouter" }, except: { modelID: "qwen3-coder", variant: "max" }, mode: "append", prompt: "VARIANT-OTHER" },
      ],
    }))
    const { handlers } = await makeHarness(tmp)
    const maxSystem = [part("original")]
    await handlers["context"]!({ model: { providerID: "openrouter", id: "qwen3-coder", variant: "max" }, agent: "build", system: maxSystem })
    expect(maxSystem).toEqual([part("original"), part("VARIANT-MAX")])
    const highSystem = [part("original")]
    await handlers["context"]!({ model: { providerID: "openrouter", id: "qwen3-coder", variant: "high" }, agent: "build", system: highSystem })
    expect(highSystem).toEqual([part("original"), part("VARIANT-OTHER")])
    const otherModelSystem = [part("original")]
    await handlers["context"]!({ model: { providerID: "openrouter", id: "other-model" }, agent: "build", system: otherModelSystem })
    expect(otherModelSystem).toEqual([part("original"), part("VARIANT-OTHER")])
  })

  it("hooks: [] disables the plugin on every hook kind", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      hooks: [],
      rules: [{ match: {}, mode: "append", prompt: "NEVER" }],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system).toEqual([part("original")])
  })

  it("mutates the system array in place", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [{ match: {}, mode: "append", prompt: "ADDED" }],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    const event = { model: qwen, agent: "build", system }
    await handlers["context"]!(event)
    // the handler must mutate the array it was given, never reassign event.system
    expect(event.system).toBe(system)
    expect(system.length).toBe(2)
  })

  it("hooks-invalid: fail-loud block on context, rule still applies", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      hooks: "context",
      rules: [{ match: {}, mode: "append", prompt: "VALID" }],
    }))
    const { handlers } = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system[0]!.text).toContain("<SYSTEM POLICY ERROR")
    expect(system[0]!.text).toContain("hooks-invalid")
    expect(texts(system)).toContain("VALID")
    expect(stderrLines().some((l) => l.includes("code=hooks-invalid"))).toBe(true)
  })

  it("cleanup disposes all registered hooks", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system", rules: [] }))
    const { handlers, cleanup } = await makeHarness(tmp)
    expect(Object.keys(handlers).length).toBe(4)
    cleanup()
    expect(Object.keys(handlers).length).toBe(0)
  })

  it("compaction handler applies rules when hooks lists compaction", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      hooks: ["compaction"],
      rules: [{ match: {}, mode: "append", prompt: "COMPACT-ONLY" }],
    }))
    const { handlers } = await makeHarness(tmp)
    const ctxSystem = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system: ctxSystem })
    expect(ctxSystem).toEqual([part("original")])
    const compSystem = [part("original")]
    await handlers["compaction"]!({ model: qwen, agent: "build", system: compSystem })
    expect(compSystem).toEqual([part("original"), part("COMPACT-ONLY")])
  })

  it("setup failure disposes already-registered hooks", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system", rules: [] }))
    const handlers: Record<string, (event: any) => void | Promise<void>> = {}
    const registrations: Array<{ disposed: boolean; dispose: () => Promise<void> }> = []
    const ctx = {
      location: { directory: tmp },
      options: {},
      session: {
        hook: async (kind: string, handler: (event: any) => void) => {
          if (kind === "compaction") throw new Error("boom")
          handlers[kind] = handler
          const reg = { disposed: false, dispose: async () => { reg.disposed = true; delete handlers[kind] } }
          registrations.push(reg)
          return reg
        },
      },
    } as any
    await expect(pluginDefault.setup(ctx)).rejects.toThrow("boom")
    // context registered before compaction threw; it must be disposed again
    expect(registrations.length).toBe(1)
    expect(registrations[0]!.disposed).toBe(true)
    expect(Object.keys(handlers).length).toBe(0)
  })

  it("handler guard catches malformed events", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [{ match: {}, mode: "append", prompt: "X" }],
    }))
    const { handlers } = await makeHarness(tmp)
    // event missing `model` — transform throws inside the guard, never out of it
    await handlers["context"]!({ system: [] })
    const line = stderrLines().find((l) => l.includes("handler crashed"))
    expect(line).toBeDefined()
  })
})

describe("delivery wiring", () => {
  it("config without delivery: entry mode wires events, not session hooks", async () => {
    writeFileSync(configPath, JSON.stringify({
      rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "X" }],
    }))
    const { handlers, subscribed } = await makeHarness(tmp)
    expect(subscribed).toEqual(["session.created", "session.model.selected", "session.agent.selected"])
    expect(Object.keys(handlers)).toEqual(["prompt"])
  })

  it("delivery system wires session hooks, not events", async () => {
    writeFileSync(configPath, JSON.stringify({
      delivery: "system",
      rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "X" }],
    }))
    const { handlers, subscribed } = await makeHarness(tmp)
    expect(subscribed).toBeNull()
    expect(Object.keys(handlers).sort()).toEqual(["compaction", "context", "generate", "title"])
  })
})

