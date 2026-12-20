# Instructions-Entry Delivery Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an `entry` delivery mode (the default) that injects rule text through OpenCode's per-session instruction entries instead of mutating the system prompt, keeping `delivery: "system"` as the opt-in legacy path.

**Architecture:** A new `src/entry.ts` module owns event-driven orchestration: it subscribes to session lifecycle events, evaluates the existing rules against each session's model and agent, and diffs per-session instruction entries (`ctx.session.instructions.entry`). The `prompt` hook re-syncs on every admission so config edits land before the next turn. `src/index.ts` picks the mode at setup from the config's `delivery` field.

**Tech Stack:** TypeScript (strict), Bun 1.5, bun:test, `@opencode/plugin` 2.6.5 (peer `^2.2.7`).

**Spec:** `docs/superpowers/specs/2026-12-20-entry-delivery-design.md`

## Global Constraints

- Repo: `/home/gjk/git-repos/opencode-sysprompt-override-plugin`, branch `v2`.
- Default mode is `entry`; `"delivery": "system"` restores legacy behavior. Configs without the field switch to entry mode — the release commit carries a breaking-change marker (`feat!:`).
- `delivery` is read once at plugin setup, like `hooks`; changing it requires an opencode.json save (plugin reload).
- In entry mode: no system-prompt mutation, no `context`/`compaction`/`generate`/`title` hook registrations; `mode` and `position` fields are ignored (entries are additive); the `hooks` field is ignored.
- Errors in both modes go to the JSONL log and the structured stderr line. The fail-loud system block exists only in system mode.
- Entry keys live under the `sysprompt-override.` prefix; entries outside the prefix are never touched.
- Never let an exception escape a hook handler or the event loop.
- Commit messages in English, conventional-commit style.
- Match semantics (providerID/modelID/variant/agent + globs + `except`, AND logic, default-only-when-nothing-matched) are unchanged; the matching input becomes the session's own model ref and agent.

## Review Focus

Input classes the spec implies but no existing test exercises; each line gets the named test in the task that owns the code.

1. A session that switches away from a matching model must lose its stale entries — test `model switch away removes the stale entry` (Task 3).
2. Entries owned by other sources must never be removed by our diff — test `foreign entry keys are untouched` (Task 3).
3. A config edit must reach the session before its next turn, not only on the next lifecycle event — test `prompt admission re-syncs changed values` (Task 3) and the mid-session edit probe (Task 7).
4. A server with no config file must produce zero API chatter from entry mode — test `no config file: sync makes no API calls` (Task 3).
5. The first model request must not race the entry put — the prompt hook must await the sync — verified by `make smoke-mock` on the new default (Task 6) and the fresh-run probe (Task 7).

---

### Task 1: Config delivery field

**Files:**
- Modify: `src/types.ts`, `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces: `export type Delivery = "system" | "entry"` (types.ts), `Config.delivery?: Delivery`, and `deliveryOf(cfg: Config): Delivery` exported from config.ts: returns `cfg.delivery` when it is `"system"` or `"entry"`, otherwise `"entry"`.

- [ ] **Step 1: Write the failing tests**

Append to `test/config.test.ts`:

```ts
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
```

Import `deliveryOf` from `../src/config`.

- [ ] **Step 2: Run to verify failure**

Run: `bun test ./test/config.test.ts -t delivery`
Expected: FAIL, `deliveryOf` is not exported.

- [ ] **Step 3: Implement**

Add `Delivery` and `Config.delivery` to types.ts. In config.ts, validate after the `hooks` validation: if `cfg.delivery` is defined and not `"system"`/`"entry"`, push `{ code: "delivery-invalid", ... }` into errors and `delete cfg.delivery`. Export `deliveryOf` per the Interfaces block.

- [ ] **Step 4: Run tests**

Run: `bun test ./test/config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/config.ts test/config.test.ts
git commit -m "feat: delivery field selects system or entry mode"
```

### Task 2: ErrorContext without a system target

**Files:**
- Modify: `src/errors.ts`
- Test: `test/errors.test.ts`

**Interfaces:**
- Produces: `ErrorContext.output` becomes optional (`output?: { system: SystemPart[] }`); `flushErrors` skips block injection when `ctx.output` is undefined. Report and stderr channels unchanged.

- [ ] **Step 1: Write the failing test**

Append to `test/errors.test.ts`:

```ts
describe("errors without a system target (entry mode)", () => {
  it("logs and reports to stderr but injects no block", () => {
    const ctx: ErrorContext = {
      logPath,
      lenient: false,
      configPath: "/fake/config.json",
      seen: new Set(),
      pendingBlocks: [],
    }
    reportError(ctx, "entry-sync-error", "get failed")
    flushErrors(ctx)
    expect(existsSync(logPath)).toBe(true)
    expect(errSpy.mock.calls[0]![0]).toContain("code=entry-sync-error")
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test ./test/errors.test.ts -t "without a system target"`
Expected: FAIL on the missing `output` typing at runtime (property reads) or the assertion.

- [ ] **Step 3: Implement**

Make `output` optional in `ErrorContext`; guard `flushErrors` with `if (!ctx.output) { ctx.pendingBlocks.length = 0; return }`.

- [ ] **Step 4: Run the full errors suite**

Run: `bun test ./test/errors.test.ts`
Expected: PASS (existing tests unaffected).

- [ ] **Step 5: Commit**

```bash
git add src/errors.ts test/errors.test.ts
git commit -m "refactor: ErrorContext works without a system target"
```

### Task 3: Entry-mode module

**Files:**
- Create: `src/entry.ts`
- Test: Create `test/entry.test.ts`

**Interfaces:**
- Consumes: `matches(rule, model, agent?)`, `loadConfigIfChanged`, `resolvePromptText`, `deliveryOf`, `reportError`, `flushErrors`, `clearCache`.
- Produces:

```ts
export interface SessionInfoLike {
  agent?: string
  model?: { providerID: string; id: string; variant?: string }
}

export interface EntryContext {
  location: { directory: string }
  event: { subscribe(opts?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<{ type: string; data?: { sessionID?: string } }> }
  session: {
    get(input: { sessionID: string }): Promise<SessionInfoLike>
    hook(name: "prompt", handler: (event: { sessionID: string }) => Promise<void> | void): Promise<{ dispose: () => Promise<void> }>
    instructions: { entry: {
      list(input: { sessionID: string }): Promise<Array<{ key: string; value: unknown }>>
      put(input: { sessionID: string; key: string; value: string }): Promise<void>
      remove(input: { sessionID: string; key: string }): Promise<void>
    } }
  }
}

export async function setupEntryMode(ctx: EntryContext): Promise<() => void>
export async function syncSession(ctx: EntryContext, sessionID: string): Promise<void>
```

Entry keys: `sysprompt-override.<rule.index>` for explicit rules, `sysprompt-override.default` for the fallback rule.

`syncSession` algorithm: return early when no config file; `session.get`; compute matched rules with `matches(rule, model, agent)`; build desired map (matched rules, or the default when nothing matched; promptFile failures report `promptfile-error` and skip that rule); `list` entries, keep those with our prefix; `put` new or changed values; `remove` our stale keys. Every API failure reports `entry-sync-error` and never throws.

`setupEntryMode`: AbortController + `ctx.event.subscribe({ types: ["session.created", "session.model.selected", "session.agent.selected"], signal })` consumed in a background loop that calls `syncSession` per event; register the `prompt` hook as `async (event) => { await syncSession(ctx, event.sessionID) }` (admission awaits it, so the put lands before the first request); return a cleanup that aborts the subscription and disposes the hook. Check `node_modules/@opencode/client/dist/promise/generated/types.d.ts` for the exact `data` payloads of the three events; all three carry `data.sessionID`.

- [ ] **Step 1: Write the failing tests**

`test/entry.test.ts` with a fake `EntryContext` (recorded subscribe types, prompt handler capture, sessions map, recorded list/put/remove, failing-session toggle) and the standard temp-dir config fixtures. Tests:

1. `matching rule puts the resolved text under its key`
2. `multiple matching rules each get an entry`
3. `default fires only when no explicit rule matched`
4. `promptFile failure reports and skips that rule`
5. `model switch away removes the stale entry` (sync once with a matching session, change the session's model, sync again)
6. `foreign entry keys are untouched` (pre-seed a foreign entry in list)
7. `no config file: sync makes no API calls` (assert get/list/put/remove all uncalled)
8. `subagent session matches by its own model and agent` (session info with agent `explore` and a rule matching that agent)
9. `session.get failure reports entry-sync-error and does not throw`
10. `setupEntryMode subscribes to the three events and registers the prompt hook; cleanup disposes both`
11. `prompt admission re-syncs changed values` (capture the prompt handler, edit config, bump mtime, invoke the handler, assert put with the new text)

- [ ] **Step 2: Run to verify failure**

Run: `bun test ./test/entry.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `src/entry.ts` per the Interfaces block**

- [ ] **Step 4: Run tests**

Run: `bun test ./test/entry.test.ts`
Expected: PASS all.

- [ ] **Step 5: Commit**

```bash
git add src/entry.ts test/entry.test.ts
git commit -m "feat: entry delivery mode with event-driven per-session sync"
```

### Task 4: Mode wiring in the entrypoint

**Files:**
- Modify: `src/index.ts`, `test/integration.test.ts`, `test/bundle.test.ts`

**Interfaces:**
- Consumes: `setupEntryMode`, `deliveryOf`, existing system-mode registration.

- [ ] **Step 1: Write the failing wiring tests**

In `test/integration.test.ts`, extend the fake context to also carry `event.subscribe` and `session.get`/`instructions.entry` recorders. Add:

1. `config without delivery: entry mode wires events, not session hooks` (config with rules but no delivery → subscribe captured with the three types, prompt hook captured, no `context`/`compaction`/`generate`/`title` handlers)
2. `delivery system wires session hooks, not events`

- [ ] **Step 2: Update existing fixtures**

Add `"delivery": "system"` to every config written by the existing system-mode scenarios in `test/integration.test.ts` and `test/bundle.test.ts` (their assertions are about system mutation).

- [ ] **Step 3: Implement the switch in `src/index.ts`**

In `setup`: `const loaded = loadConfigIfChanged(ctx.location.directory)`; `const mode = loaded ? deliveryOf(loaded.cfg) : "entry"`; if `mode === "entry"` return `setupEntryMode(ctx)`, else the existing guard/registration path unchanged.

- [ ] **Step 4: Run the full suite and tsc**

Run: `bun test ./test/ && bun x tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/index.ts test/integration.test.ts test/bundle.test.ts
git commit -m "feat!: entry delivery is the default mode"
```

### Task 5: Schema, README, example

**Files:**
- Modify: `schemas/system-prompts.schema.json`, `README.md`, `examples/system-prompts.example.json`

- [ ] **Step 1: Schema**

Root property `delivery`: enum `["system", "entry"]`, default `"entry"`, one-line description.

- [ ] **Step 2: README**

New "Delivery modes" section: entry is the default (per-session instruction entries, server-side `<context>` rendering, chronological updates on edits, folding at compaction, subagent coverage via the child session's own model/agent); `system` is the opt-in legacy path (direct system mutation, `mode`/`position`/`hooks` only apply there); changing `delivery` needs a plugin reload; entry-mode errors log and stderr without the prompt block. Update the caveats list accordingly.

- [ ] **Step 3: Example**

Add `"delivery": "entry"` to the example config.

- [ ] **Step 4: Validate JSON and commit**

Run: `bun -e 'JSON.parse(require("node:fs").readFileSync("schemas/system-prompts.schema.json","utf8")); JSON.parse(require("node:fs").readFileSync("examples/system-prompts.example.json","utf8"))'`
Expected: no throw.

```bash
git add schemas README.md examples
git commit -m "docs: delivery modes reference"
```

### Task 6: Full verification and push

- [ ] **Step 1: `make ci`**

Expected: PASS.

- [ ] **Step 2: `make smoke-mock`**

The smoke now exercises the entry default end to end: the temp project session is created, the prompt admission awaits the sync, and the nonce must reach the system message of the mock request (expected inside a `<context key="sysprompt-override.0">` block). Expected: `smoke-mock PASSED`. On failure, debug the race or rendering per systematic-debugging before anything else.

- [ ] **Step 3: Push**

```bash
git push origin v2
```

### Task 7: Real end-to-end probes

**Files:** none committed unless a probe finds a defect.

- [ ] **Step 1: Fresh-run probe (default entry, real model)**

Marker rule for `zhipuai-coding-plan/glm-5.3-flash` in the global config (no delivery field). `opencode run --model zhipuai-coding-plan/glm-5.3-flash` asks the model to recite the directive and quote the surrounding tag. Record the rendering (answers the design's open item: first-put semantics).

- [ ] **Step 2: Mid-session edit probe**

Second message in the same session after editing the rule text; the recitation must show the new text.

- [ ] **Step 3: Subagent probe**

Reload the live plugin (`touch` the global opencode.json; confirm the "loading plugin" log line), then dispatch a subagent from this session with a probe question; its report must reflect the rules matching the subagent session's own model and agent.

- [ ] **Step 4: Restore the real config and report**

Restore the three real rules (no delivery field → entry mode live). Report the probe outcomes; no commit unless a defect was found and fixed.
