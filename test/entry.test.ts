import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from "node:fs"
import { join } from "node:path"
import * as os from "node:os"
import { tmpdir } from "node:os"
import { clearCache } from "../src/config"
import { syncSession, setupEntryMode, resetEntryState, type EntryContext, type SessionInfoLike } from "../src/entry"
import * as fs from "node:fs"

let tmp: string
let opencodeDir: string
let configPath: string
let fakeHome: string
let homedirSpy: ReturnType<typeof spyOn>
let errSpy: ReturnType<typeof spyOn>

interface Recorded {
  subscribeCalls: number
  subscribedTypes: string[] | null
  abortSignal: AbortSignal | null
  promptHandler: ((event: { sessionID: string }) => Promise<void> | void) | null
  promptDisposed: boolean
  gets: string[]
  lists: string[]
  puts: Array<{ sessionID: string; key: string; value: string }>
  removes: Array<{ sessionID: string; key: string }>
  entriesBySession: Map<string, Array<{ key: string; value: unknown }>>
  sessions: Map<string, SessionInfoLike>
  failGet: boolean
  failList: boolean
  failPut: boolean
  failRemove: boolean
  pushEvent: (ev: { type: string; data?: { sessionID?: string } }) => void
  breakStream: (err: Error) => void
  holdNextGet: () => () => void
}

function makeCtx(directory: string): { ctx: EntryContext; rec: Recorded } {
  const rec: Recorded = {
    subscribeCalls: 0,
    subscribedTypes: null,
    abortSignal: null,
    promptHandler: null,
    promptDisposed: false,
    gets: [],
    lists: [],
    puts: [],
    removes: [],
    entriesBySession: new Map(),
    sessions: new Map(),
    failGet: false,
    failList: false,
    failPut: false,
    failRemove: false,
    pushEvent: () => {},
    breakStream: () => {},
    holdNextGet: () => () => {},
  }
  let getGate: Promise<void> | null = null
  const ctx: EntryContext = {
    location: { directory },
    event: {
      subscribe: (opts?: { types?: string[]; signal?: AbortSignal }) => {
        rec.subscribeCalls++
        rec.subscribedTypes = opts?.types ?? null
        rec.abortSignal = opts?.signal ?? null
        const queue: Array<{ type: string; data?: { sessionID?: string } }> = []
        let wake: (() => void) | null = null
        rec.pushEvent = (ev) => {
          queue.push(ev)
          const w = wake
          wake = null
          w?.()
        }
        rec.breakStream = (err: Error) => {
          queue.push({ __err: err } as any)
          const w = wake
          wake = null
          w?.()
        }
        return {
          async *[Symbol.asyncIterator]() {
            while (true) {
              while (queue.length > 0) {
                const ev = queue.shift()!
                if ((ev as any).__err) throw (ev as any).__err
                yield ev
              }
              await new Promise<void>((resolve) => { wake = resolve })
            }
          },
        }
      },
    },
    session: {
      get: async (input: { sessionID: string }) => {
        if (rec.failGet) throw new Error("get failed")
        rec.gets.push(input.sessionID)
        if (getGate !== null) await getGate
        const info = rec.sessions.get(input.sessionID)
        if (info === undefined) throw new Error("no such session: " + input.sessionID)
        return info
      },
      hook: async (_name: "prompt", handler: (event: { sessionID: string }) => Promise<void> | void) => {
        rec.promptHandler = handler
        return { dispose: async () => { rec.promptDisposed = true } }
      },
      instructions: {
        entry: {
          list: async (input: { sessionID: string }) => {
            if (rec.failList) throw new Error("list failed")
            rec.lists.push(input.sessionID)
            return [...(rec.entriesBySession.get(input.sessionID) ?? [])]
          },
          put: async (input: { sessionID: string; key: string; value: string }) => {
            if (rec.failPut) throw new Error("put failed")
            rec.puts.push({ ...input })
            const arr = rec.entriesBySession.get(input.sessionID) ?? []
            const existing = arr.find((e) => e.key === input.key)
            if (existing !== undefined) existing.value = input.value
            else arr.push({ key: input.key, value: input.value })
            rec.entriesBySession.set(input.sessionID, arr)
          },
          remove: async (input: { sessionID: string; key: string }) => {
            if (rec.failRemove) throw new Error("remove failed")
            rec.removes.push({ ...input })
            const arr = rec.entriesBySession.get(input.sessionID) ?? []
            const i = arr.findIndex((e) => e.key === input.key)
            if (i >= 0) arr.splice(i, 1)
            rec.entriesBySession.set(input.sessionID, arr)
          },
        },
      },
    },
  }
  rec.holdNextGet = () => {
    let release!: () => void
    getGate = new Promise<void>((r) => { release = r })
    return () => {
      release()
      getGate = null
    }
  }
  return { ctx, rec }
}

function setConfig(cfg: object, opts: { bump?: boolean } = {}) {
  writeFileSync(configPath, JSON.stringify(cfg))
  if (opts.bump) {
    const future = new Date(Date.now() + 5000)
    utimesSync(configPath, future, future)
  }
}

const qwenSession: SessionInfoLike = { agent: "build", model: { providerID: "openrouter", id: "qwen3-coder" } }
const claudeSession: SessionInfoLike = { agent: "build", model: { providerID: "anthropic", id: "claude-sonnet-4-6" } }

function stderrLines(): string[] {
  return errSpy.mock.calls.map((c) => String(c[0]))
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "entry-test-"))
  fakeHome = mkdtempSync(join(tmpdir(), "entry-test-home-"))
  homedirSpy = spyOn(os, "homedir").mockReturnValue(fakeHome)
  opencodeDir = join(tmp, ".opencode")
  mkdirSync(opencodeDir, { recursive: true })
  configPath = join(opencodeDir, "system-prompts.json")
  clearCache()
  resetEntryState()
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

describe("syncSession", () => {
  it("matching rule puts the resolved text under its key", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter", modelID: "qwen3-coder" }, mode: "append", prompt: "RULE-TEXT" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts).toEqual([{ sessionID: "ses1", key: "sysprompt-override.openrouter.qwen3-coder", value: "RULE-TEXT" }])
  })

  it("multiple matching rules each get an entry", async () => {
    setConfig({ rules: [
      { match: { providerID: "openrouter" }, mode: "append", prompt: "A" },
      { match: { agent: "build" }, mode: "append", prompt: "B" },
    ] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts.map((p) => p.key)).toEqual(["sysprompt-override.openrouter", "sysprompt-override.build"])
  })

  it("default fires only when no explicit rule matched", async () => {
    setConfig({
      default: { mode: "append", prompt: "DEFAULT-TEXT" },
      rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "RULE" }],
    })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses-claude", claudeSession)
    await syncSession(ctx, "ses-claude")
    expect(rec.puts).toEqual([{ sessionID: "ses-claude", key: "sysprompt-override.default", value: "DEFAULT-TEXT" }])
    // a matching session gets only the rule, not the default
    rec.sessions.set("ses-qwen", qwenSession)
    await syncSession(ctx, "ses-qwen")
    expect(rec.puts.filter((p) => p.sessionID === "ses-qwen")).toEqual([{ sessionID: "ses-qwen", key: "sysprompt-override.openrouter", value: "RULE" }])
  })

  it("promptFile failure reports and skips that rule", async () => {
    setConfig({ rules: [
      { match: { providerID: "openrouter" }, mode: "append", promptFile: "./missing.md" },
      { match: {}, mode: "append", prompt: "VALID" },
    ] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts.map((p) => p.key)).toEqual(["sysprompt-override"])
    expect(stderrLines().some((l) => l.includes("code=promptfile-error"))).toBe(true)
  })

  it("model switch away removes the stale entry", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts.length).toBe(1)
    rec.sessions.set("ses1", claudeSession)
    await syncSession(ctx, "ses1")
    expect(rec.removes).toEqual([{ sessionID: "ses1", key: "sysprompt-override.openrouter" }])
  })

  it("foreign entry keys are untouched", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    rec.entriesBySession.set("ses1", [{ key: "other-source", value: "keep me" }])
    await syncSession(ctx, "ses1")
    expect(rec.removes).toEqual([])
    expect(rec.entriesBySession.get("ses1")!.some((e) => e.key === "other-source")).toBe(true)
    expect(rec.puts.map((p) => p.key)).toEqual(["sysprompt-override"])
  })

  it("no config file: sync makes no API calls", async () => {
    const { ctx, rec } = makeCtx(tmp)
    await syncSession(ctx, "ses1")
    expect(rec.gets.length).toBe(0)
    expect(rec.lists.length).toBe(0)
    expect(rec.puts.length).toBe(0)
    expect(rec.removes.length).toBe(0)
  })

  it("subagent session matches by its own model and agent", async () => {
    setConfig({ rules: [{ match: { agent: "explore", providerID: "openrouter" }, mode: "append", prompt: "SUB" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses-child", { agent: "explore", model: { providerID: "openrouter", id: "any-model" } })
    await syncSession(ctx, "ses-child")
    expect(rec.puts).toEqual([{ sessionID: "ses-child", key: "sysprompt-override.openrouter.explore", value: "SUB" }])
    rec.sessions.set("ses-main", qwenSession)
    await syncSession(ctx, "ses-main")
    expect(rec.puts.filter((p) => p.sessionID === "ses-main").length).toBe(0)
  })

  it("session.get failure reports entry-sync-error and does not throw", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.failGet = true
    await expect(syncSession(ctx, "ses1")).resolves.toBeUndefined()
    expect(stderrLines().some((l) => l.includes("code=entry-sync-error"))).toBe(true)
    expect(rec.lists.length).toBe(0)
  })
})

describe("setupEntryMode", () => {
  it("subscribes to the three events and registers the prompt hook; cleanup disposes both", async () => {
    setConfig({ rules: [] })
    const { ctx, rec } = makeCtx(tmp)
    const cleanup = await setupEntryMode(ctx)
    expect(rec.subscribedTypes).toEqual(["session.created", "session.model.selected", "session.agent.selected"])
    expect(rec.promptHandler).not.toBeNull()
    cleanup()
    expect(rec.promptDisposed).toBe(true)
    expect(rec.abortSignal?.aborted).toBe(true)
  })

  it("prompt admission re-syncs changed values", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "V1" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await setupEntryMode(ctx)
    await syncSession(ctx, "ses1")
    expect(rec.puts.filter((p) => p.value === "V1").length).toBe(1)
    // edit the rule text; the prompt handler must push the new value before the next turn
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "V2" }] }, { bump: true })
    await rec.promptHandler!({ sessionID: "ses1" })
    expect(rec.puts.some((p) => p.value === "V2")).toBe(true)
  })
})

describe("review follow-up fixes", () => {
  it("config deletion removes the plugin's stale entries", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts.length).toBe(1)
    rmSync(configPath)
    await syncSession(ctx, "ses1")
    expect(rec.removes).toEqual([{ sessionID: "ses1", key: "sysprompt-override" }])
  })

  it("sync errors from different sessions are not deduped together", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.failGet = true
    await syncSession(ctx, "ses1")
    await syncSession(ctx, "ses2")
    expect(stderrLines().filter((l) => l.includes("code=entry-sync-error")).length).toBe(2)
  })

  it("prompt handler guard: config stat race does not reject the admission", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await setupEntryMode(ctx)
    const realStat = fs.statSync
    const spy = spyOn(fs, "statSync").mockImplementation(((p: any) => {
      if (String(p) === configPath) throw new Error("TOCTOU race")
      return realStat(p as any)
    }) as any)
    try {
      await rec.promptHandler!({ sessionID: "ses1" })
      expect(stderrLines().some((l) => l.includes("prompt sync crashed"))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("review follow-up coverage", () => {
  it("lifecycle events drive the sync loop", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses-ev", qwenSession)
    await setupEntryMode(ctx)
    rec.pushEvent({ type: "session.created", data: { sessionID: "ses-ev" } })
    await new Promise((r) => setTimeout(r, 50))
    expect(rec.gets).toContain("ses-ev")
    expect(rec.puts.some((p) => p.sessionID === "ses-ev")).toBe(true)
  })

  it("value unchanged between syncs produces zero writes", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "STABLE" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    await syncSession(ctx, "ses1")
    expect(rec.puts.length).toBe(1)
  })

  it("list failure reports entry-sync-error and does not throw", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    rec.failList = true
    await expect(syncSession(ctx, "ses1")).resolves.toBeUndefined()
    expect(stderrLines().some((l) => l.includes("code=entry-sync-error"))).toBe(true)
  })

  it("put failure reports entry-sync-error and does not throw", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    rec.failPut = true
    await expect(syncSession(ctx, "ses1")).resolves.toBeUndefined()
    expect(stderrLines().some((l) => l.includes("code=entry-sync-error"))).toBe(true)
  })

  it("remove failure reports entry-sync-error and does not throw", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    rec.failRemove = true
    rec.sessions.set("ses1", claudeSession)
    await expect(syncSession(ctx, "ses1")).resolves.toBeUndefined()
    expect(stderrLines().some((l) => l.includes("code=entry-sync-error"))).toBe(true)
  })

  it("malformed config removes stale entries", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts.length).toBe(1)
    writeFileSync(configPath, "{ broken json")
    const future = new Date(Date.now() + 5000)
    utimesSync(configPath, future, future)
    await syncSession(ctx, "ses1")
    expect(rec.removes).toEqual([{ sessionID: "ses1", key: "sysprompt-override.openrouter" }])
  })
})


describe("second review follow-ups", () => {
  it("prompt registration failure aborts the event subscription", async () => {
    setConfig({ rules: [] })
    const { ctx, rec } = makeCtx(tmp)
    const origHook = ctx.session.hook
    ;(ctx as any).session.hook = async (name: string, handler: any) => {
      if (name === "prompt") throw new Error("hook registration failed")
      return origHook(name as "prompt", handler)
    }
    await expect(setupEntryMode(ctx)).rejects.toThrow("hook registration failed")
    expect(rec.abortSignal?.aborted).toBe(true)
  })

  it("event loop failure logs; normal abort stays silent", async () => {
    setConfig({ rules: [] })
    const { ctx, rec } = makeCtx(tmp)
    const cleanup = await setupEntryMode(ctx)
    rec.breakStream(new Error("stream died"))
    await new Promise((r) => setTimeout(r, 30))
    expect(stderrLines().some((l) => l.includes("event sync loop ended"))).toBe(true)
    const before = errSpy.mock.calls.length
    cleanup()
    await new Promise((r) => setTimeout(r, 30))
    expect(errSpy.mock.calls.length).toBe(before)
  })

  it("concurrent syncs for one session are serialized", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    const release = rec.holdNextGet()
    await setupEntryMode(ctx)
    rec.pushEvent({ type: "session.created", data: { sessionID: "ses1" } })
    await new Promise((r) => setTimeout(r, 30))
    const second = rec.promptHandler!({ sessionID: "ses1" })
    await new Promise((r) => setTimeout(r, 30))
    expect(rec.gets.length).toBe(1)
    release()
    await second
    expect(rec.gets.length).toBe(2)
  })
})

describe("entry keys", () => {
  it("legacy index keys are removed on the first sync after upgrade", async () => {
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    rec.entriesBySession.set("ses1", [{ key: "sysprompt-override.0", value: "A" }])
    await syncSession(ctx, "ses1")
    expect(rec.puts.map((p) => p.key)).toEqual(["sysprompt-override.openrouter"])
    expect(rec.removes).toEqual([{ sessionID: "ses1", key: "sysprompt-override.0" }])
  })

  it("the default entry is not rewritten after the upgrade", async () => {
    setConfig({ default: { mode: "append", prompt: "DEFAULT-TEXT" } })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", claudeSession)
    rec.entriesBySession.set("ses1", [{ key: "sysprompt-override.default", value: "DEFAULT-TEXT" }])
    await syncSession(ctx, "ses1")
    expect(rec.puts).toEqual([])
    expect(rec.removes).toEqual([])
  })

  it("a rule narrowed from no match to a provider replaces the bare key", async () => {
    setConfig({ rules: [{ match: {}, mode: "append", prompt: "A" }] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts.map((p) => p.key)).toEqual(["sysprompt-override"])
    setConfig({ rules: [{ match: { providerID: "openrouter" }, mode: "append", prompt: "A" }] }, { bump: true })
    await syncSession(ctx, "ses1")
    expect(rec.removes).toEqual([{ sessionID: "ses1", key: "sysprompt-override" }])
    expect(rec.puts.map((p) => p.key)).toEqual(["sysprompt-override", "sysprompt-override.openrouter"])
  })

  it("colliding rules get distinct keys", async () => {
    writeFileSync(join(opencodeDir, "a.md"), "A-TEXT")
    writeFileSync(join(opencodeDir, "b.md"), "B-TEXT")
    setConfig({ rules: [
      { match: { modelID: "qwen3-coder" }, mode: "append", promptFile: "a.md" },
      { match: { modelID: "qwen3-coder" }, mode: "append", promptFile: "b.md" },
    ] })
    const { ctx, rec } = makeCtx(tmp)
    rec.sessions.set("ses1", qwenSession)
    await syncSession(ctx, "ses1")
    expect(rec.puts).toEqual([
      { sessionID: "ses1", key: "sysprompt-override.qwen3-coder.a.md", value: "A-TEXT" },
      { sessionID: "ses1", key: "sysprompt-override.qwen3-coder.b.md", value: "B-TEXT" },
    ])
  })
})
