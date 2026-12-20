import { join } from "node:path"
import { loadConfigIfChanged, resolvePromptText, type LoadedConfig } from "./config"
import { matches } from "./match"
import { reportError, flushErrors, type ErrorContext } from "./errors"
import type { ModelLike, ParsedRule } from "./types"

const KEY_PREFIX = "sysprompt-override."

/** Process-level state: once a config has been seen, its disappearance
 * triggers entry cleanup instead of a silent no-op, so deleting the config
 * still undoes the rules for live sessions. */
let hasSeenConfig = false
let lastLogPath: string | undefined
let lastConfigPath: string | undefined

/** Test hook: clears the process-level "config has been seen" state. */
export function resetEntryState(): void {
  hasSeenConfig = false
  lastLogPath = undefined
  lastConfigPath = undefined
}
const DEFAULT_KEY = KEY_PREFIX + "default"

const SYNC_EVENT_TYPES = ["session.created", "session.model.selected", "session.agent.selected"]

export interface SessionInfoLike {
  agent?: string | undefined
  model?: { providerID: string; id: string; variant?: string | undefined } | undefined
}

export interface EntryContext {
  location: { directory: string }
  event: {
    // Structurally loose on purpose: the SDK's subscribe is generic over a
    // branded event-name union a decoupled structural type cannot express.
    subscribe(opts?: any): AsyncIterable<{ type: string; data?: Record<string, unknown> }>
  }
  session: {
    get(input: { sessionID: string }): Promise<SessionInfoLike>
    hook(
      name: "prompt",
      handler: (event: { sessionID: string }) => Promise<void> | void,
    ): Promise<{ dispose: () => Promise<void> }>
    instructions: {
      entry: {
        list(input: { sessionID: string }): Promise<Array<{ key: string; value: unknown }>>
        put(input: { sessionID: string; key: string; value: string }): Promise<void>
        remove(input: { sessionID: string; key: string }): Promise<void>
      }
    }
  }
}

function makeErrorContext(loaded: LoadedConfig): ErrorContext {
  return {
    logPath: loaded.logPath,
    lenient: loaded.cfg.lenient === true,
    configPath: loaded.path,
    seen: loaded.seen,
    pendingBlocks: [],
  }
}

/**
 * Evaluates the rules against one session's model and agent and reconciles
 * this plugin's instruction entries for that session: put new or changed
 * values, remove stale keys, never touch entries outside the
 * "sysprompt-override." prefix. Never throws.
 */
export async function syncSession(ctx: EntryContext, sessionID: string): Promise<void> {
  const loaded = loadConfigIfChanged(ctx.location.directory)
  if (loaded === null) {
    if (!hasSeenConfig) return
    await removeAllEntries(ctx, sessionID)
    return
  }
  hasSeenConfig = true
  lastLogPath = loaded.logPath
  lastConfigPath = loaded.path

  const errCtx = makeErrorContext(loaded)

  let info: SessionInfoLike
  try {
    info = await ctx.session.get({ sessionID })
  } catch (err) {
    reportError(errCtx, "entry-sync-error", String(err), { dedupeKey: `get:${sessionID}` })
    flushErrors(errCtx)
    return
  }

  // A session without a model cannot match anything yet; model.selected
  // will fire and re-sync once a model is chosen.
  if (info.model === undefined) return

  const model: ModelLike = {
    providerID: info.model.providerID,
    id: info.model.id,
    ...(info.model.variant !== undefined ? { variant: info.model.variant } : {}),
  }

  for (const e of loaded.errors) {
    reportError(errCtx, e.code, e.message, e.ruleIndex !== undefined ? { ruleIndex: e.ruleIndex } : {})
  }

  const matched: ParsedRule[] = loaded.parsedRules.filter((r) => matches(r, model, info.agent))

  const desired = new Map<string, string>()
  if (matched.length > 0) {
    for (const rule of matched) {
      try {
        desired.set(KEY_PREFIX + rule.index, resolvePromptText(rule, loaded.dir))
      } catch (err) {
        reportError(errCtx, "promptfile-error", String(err), { ruleIndex: rule.index })
      }
    }
  } else if (loaded.parsedDefault) {
    try {
      desired.set(DEFAULT_KEY, resolvePromptText(loaded.parsedDefault, loaded.dir))
    } catch (err) {
      reportError(errCtx, "default-promptfile-error", String(err))
    }
  }

  let current: Array<{ key: string; value: unknown }> = []
  try {
    current = (await ctx.session.instructions.entry.list({ sessionID })).filter((e) => e.key.startsWith(KEY_PREFIX))
  } catch (err) {
    reportError(errCtx, "entry-sync-error", String(err), { dedupeKey: `list:${sessionID}` })
    flushErrors(errCtx)
    return
  }

  for (const [key, value] of desired) {
    const existing = current.find((e) => e.key === key)
    if (existing === undefined || existing.value !== value) {
      try {
        await ctx.session.instructions.entry.put({ sessionID, key, value })
      } catch (err) {
        reportError(errCtx, "entry-sync-error", String(err), { dedupeKey: `put:${sessionID}:${key}` })
      }
    }
  }
  for (const e of current) {
    if (!desired.has(e.key)) {
      try {
        await ctx.session.instructions.entry.remove({ sessionID, key: e.key })
      } catch (err) {
        reportError(errCtx, "entry-sync-error", String(err), { dedupeKey: `remove:${sessionID}:${e.key}` })
      }
    }
  }

  flushErrors(errCtx)
}

/** Config existed and is now gone: remove every entry under our prefix. */
async function removeAllEntries(ctx: EntryContext, sessionID: string): Promise<void> {
  const errCtx: ErrorContext = {
    logPath: lastLogPath ?? join(ctx.location.directory, ".opencode", "system-prompt-override.log"),
    lenient: false,
    ...(lastConfigPath !== undefined ? { configPath: lastConfigPath } : {}),
    seen: new Set(),
    pendingBlocks: [],
  }
  let current: Array<{ key: string }> = []
  try {
    current = (await ctx.session.instructions.entry.list({ sessionID })).filter((e) => e.key.startsWith(KEY_PREFIX))
  } catch (err) {
    reportError(errCtx, "entry-sync-error", String(err), { dedupeKey: `list:${sessionID}` })
    flushErrors(errCtx)
    return
  }
  for (const e of current) {
    try {
      await ctx.session.instructions.entry.remove({ sessionID, key: e.key })
    } catch (err) {
      reportError(errCtx, "entry-sync-error", String(err), { dedupeKey: `remove:${sessionID}:${e.key}` })
    }
  }
  flushErrors(errCtx)
}

/**
 * Wires entry mode: a background event loop syncs sessions on lifecycle
 * events, and the prompt hook syncs again on every admission so an edited
 * config lands before the session's next turn. The returned cleanup aborts
 * the subscription and disposes the hook.
 */
export async function setupEntryMode(ctx: EntryContext): Promise<() => void> {
  const controller = new AbortController()
  const subscription = ctx.event.subscribe({
    types: [...SYNC_EVENT_TYPES],
    signal: controller.signal,
  })
  void (async () => {
    try {
      for await (const event of subscription) {
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string") continue
        try {
          await syncSession(ctx, sessionID)
        } catch (err) {
          console.error("[opencode-sysprompt-override] event sync crashed:", err)
        }
      }
    } catch {
      // An aborted subscription or an escaped sync must never crash the plugin.
    }
  })()

  const registration = await ctx.session.hook("prompt", async (event) => {
    try {
      await syncSession(ctx, event.sessionID)
    } catch (err) {
      // Last-resort guard, same contract as system mode's guard.
      console.error("[opencode-sysprompt-override] prompt sync crashed:", err)
    }
  })

  return () => {
    controller.abort()
    void registration.dispose()
  }
}
