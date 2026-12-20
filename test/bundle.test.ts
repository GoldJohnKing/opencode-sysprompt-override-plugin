/**
 * Smoke 1: bundle integration test.
 *
 * Imports dist/index.js (the built bundle) and exercises the same key scenarios
 * as test/integration.test.ts to catch bundle-level issues such as broken
 * imports, missing transformations, or dead-code elimination removing used code.
 *
 * Run via:  make smoke-bundle  (not included in `make test`)
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as os from "node:os"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"

let pluginDef: { id: string; setup: (ctx: any) => Promise<any> }

const qwen = {
  providerID: "openrouter",
  id: "qwen3-coder",
}

const claude = {
  providerID: "anthropic",
  id: "claude-sonnet-4-6",
}

const part = (text: string) => ({ type: "text", text })
const texts = (system: Array<{ text: string }>) => system.map((p) => p.text)

let tmp: string
let opencodeDir: string
let configPath: string
let fakeHome: string
let homedirSpy: ReturnType<typeof spyOn>

async function makeHarness(directory: string) {
  const handlers: Record<string, (event: any) => void | Promise<void>> = {}
  const ctx = {
    location: { directory },
    options: {},
    event: {
      subscribe: (opts?: any) => (async function* () {})(),
    },
    session: {
      hook: async (kind: string, handler: (event: any) => void) => {
        handlers[kind] = handler
        return { dispose: async () => { delete handlers[kind] } }
      },
      get: async () => { throw new Error("no sessions in bundle harness") },
      instructions: {
        entry: {
          list: async () => [],
          put: async () => {},
          remove: async () => {},
        },
      },
    },
  } as any
  await pluginDef.setup(ctx)
  return handlers
}

beforeAll(async () => {
  // Always rebuild to ensure the bundle is fresh.
  const result = spawnSync(
    "bun",
    ["build", "src/index.ts", "--target=bun", "--outdir=dist", "--format=esm", "--external", "@opencode/plugin"],
    {
      cwd: join(import.meta.dir, ".."),
      stdio: "pipe",
    },
  )
  if (result.status !== 0) {
    throw new Error(`Bundle build failed:\n${result.stderr?.toString()}`)
  }

  // Dynamic import of the built bundle.
  const mod = await import("../dist/index.js")
  pluginDef = mod.default
})

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bundle-smoke-"))
  fakeHome = mkdtempSync(join(tmpdir(), "bundle-smoke-home-"))
  homedirSpy = spyOn(os, "homedir").mockReturnValue(fakeHome)
  delete process.env.OPENCODE_SYSTEM_PROMPT_CONFIG
  opencodeDir = join(tmp, ".opencode")
  mkdirSync(opencodeDir, { recursive: true })
  configPath = join(opencodeDir, "system-prompts.json")
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
  homedirSpy.mockRestore()
})

describe("bundled plugin smoke", () => {
  it("happy path: qwen replace rule applies", async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        delivery: "system",
        default: { mode: "append", prompt: "DEFAULT" },
        rules: [{ match: { modelIDGlob: "qwen*" }, mode: "replace", prompt: "QWEN-BUNDLE-OVERRIDE" }],
      }),
    )
    const handlers = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system).toEqual([part("QWEN-BUNDLE-OVERRIDE")])
  })

  it("fail-loud: missing promptFile injects error block and writes log", async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        delivery: "system",
        rules: [
          { match: { modelIDGlob: "qwen*" }, mode: "replace", promptFile: "./missing.md" },
          { match: {}, mode: "append", prompt: "VALID" },
        ],
      }),
    )
    const handlers = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: qwen, agent: "build", system })
    expect(system[0]!.text).toContain("<SYSTEM POLICY ERROR")
    expect(texts(system)).toContain("VALID")

    const logPath = join(opencodeDir, "system-prompt-override.log")
    expect(existsSync(logPath)).toBe(true)
    const entry = JSON.parse(readFileSync(logPath, "utf8").trim().split("\n")[0]!)
    expect(entry.code).toBe("promptfile-error")
    expect(entry.ruleIndex).toBe(0)
  })

  it("default fires when no explicit rule matched", async () => {
    writeFileSync(
      configPath,
      JSON.stringify({
        delivery: "system",
        default: { mode: "append", prompt: "DEFAULT-BUNDLE" },
        rules: [{ match: { modelIDGlob: "qwen*" }, mode: "replace", prompt: "QWEN" }],
      }),
    )
    const handlers = await makeHarness(tmp)
    const system = [part("original")]
    await handlers["context"]!({ model: claude, agent: "build", system })
    expect(system).toEqual([part("original"), part("DEFAULT-BUNDLE")])
  })

  it("no config file: entry mode wired and inert", async () => {
    // Don't write configPath — entry mode is wired (default) and the sync is a no-op
    const handlers = await makeHarness(tmp)
    expect(Object.keys(handlers)).toEqual(["prompt"])
    await handlers["prompt"]!({ sessionID: "ses-none" })
  })
})
