import { Plugin } from "@opencode/plugin"
import { deliveryOf, hookKinds, loadConfigIfChanged, resolvePromptText } from "./config"
import { setupEntryMode } from "./entry"
import { matches } from "./match"
import { applyRule } from "./apply"
import { reportError, flushErrors, type ErrorContext } from "./errors"
import type { HookKind, ModelLike, ParsedRule, SystemPart } from "./types"

/**
 * Structural view of a V2 session hook event. The SDK's per-hook event types
 * (SessionContext, SessionCompaction, SessionGenerate, SessionTitle) are all
 * assignable to this shape; the title event simply carries no agent.
 */
interface HookEvent {
  model: ModelLike
  agent?: string
  system: SystemPart[]
}

export default Plugin.define({
  id: "opencode-sysprompt-override",
  async setup(ctx) {
    // The delivery mode is fixed at load time, like the hooks field.
    const initial = (() => {
      try {
        return loadConfigIfChanged(ctx.location.directory)
      } catch {
        return null
      }
    })()
    if (deliveryOf(initial?.cfg ?? {}) === "entry") {
      return setupEntryMode(ctx)
    }
    const guard = (kind: HookKind) => (event: HookEvent) => {
      try {
        transform(ctx.location.directory, kind, event)
      } catch (err) {
        // Last-resort guard. Each step inside transform has its own handling;
        // anything that still escapes must never reach the OpenCode runner.
        console.error("[opencode-sysprompt-override] handler crashed:", err)
      }
    }
    const registrations: Array<{ dispose: () => Promise<void> }> = []
    try {
      registrations.push(await ctx.session.hook("context", guard("context")))
      registrations.push(await ctx.session.hook("compaction", guard("compaction")))
      registrations.push(await ctx.session.hook("generate", guard("generate")))
      registrations.push(await ctx.session.hook("title", guard("title")))
    } catch (err) {
      // A partial registration must not stay live when a later one fails.
      for (const r of registrations) void r.dispose()
      throw err
    }
    return () => {
      for (const r of registrations) void r.dispose()
    }
  },
})

function transform(
  projectDir: string,
  kind: HookKind,
  event: HookEvent,
): void {
  const loaded = loadConfigIfChanged(projectDir)
  if (!loaded) return
  if (!hookKinds(loaded.cfg).includes(kind)) return

  const model: ModelLike = {
    providerID: event.model.providerID,
    id: event.model.id,
    ...(event.model.variant !== undefined ? { variant: event.model.variant } : {}),
  }

  const errCtx: ErrorContext = {
    logPath: loaded.logPath,
    lenient: loaded.cfg.lenient === true,
    configPath: loaded.path,
    output: event,
    seen: loaded.seen,
    pendingBlocks: [],
  }

  for (const e of loaded.errors) {
    reportError(errCtx, e.code, e.message, e.ruleIndex !== undefined ? { ruleIndex: e.ruleIndex } : {})
  }

  const matched: ParsedRule[] = loaded.parsedRules.filter((r) => matches(r, model, event.agent))

  for (const rule of matched) {
    let text: string
    try {
      text = resolvePromptText(rule, loaded.dir)
    } catch (err) {
      reportError(errCtx, "promptfile-error", String(err), { ruleIndex: rule.index })
      continue
    }
    applyRule(rule, text, event)
  }

  if (matched.length === 0 && loaded.parsedDefault) {
    let text: string
    try {
      text = resolvePromptText(loaded.parsedDefault, loaded.dir)
    } catch (err) {
      reportError(errCtx, "default-promptfile-error", String(err))
      flushErrors(errCtx)
      return
    }
    applyRule(loaded.parsedDefault, text, event)
  }

  flushErrors(errCtx)
}
