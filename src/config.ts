import { existsSync, statSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { homedir } from "node:os"
import type { Config, Delivery, HookKind, MatchSpec, ParsedRule, Rule } from "./types"
import { compileMatch } from "./match"
import { assignEntryKeys } from "./entry-key"

export interface LoadedConfig {
  path: string
  dir: string
  logPath: string
  mtimeMs: number
  cfg: Config
  parsedRules: ParsedRule[]
  parsedDefault: ParsedRule | null
  errors: Array<{ code: string; message: string; ruleIndex?: number }>
  seen: Set<string>
  entryKeys: ReadonlyMap<number, string>
}

// One cache entry per config file path. The V2 shared server routes requests
// from several project directories through one plugin instance, so a single
// cached entry would thrash: every request from another directory would
// re-read and re-parse the file, and the error-dedup set would reset each
// time, re-reporting the same errors on every request.
const cache = new Map<string, LoadedConfig>()

export function loadConfigIfChanged(projectDir: string): LoadedConfig | null {
  const found = configCandidates(projectDir).find((p) => existsSync(p))
  if (!found) return null

  const st = statSync(found)
  const hit = cache.get(found)
  if (hit && hit.mtimeMs === st.mtimeMs) return hit

  const dir = dirname(found)
  const logPath = join(dir, "system-prompt-override.log")
  const seen = new Set<string>()
  const errors: LoadedConfig["errors"] = []

  let raw: string
  try {
    raw = readFileSync(found, "utf8")
  } catch (err) {
    const failed: LoadedConfig = {
      path: found, dir, logPath, mtimeMs: st.mtimeMs,
      cfg: {}, parsedRules: [], parsedDefault: null, entryKeys: new Map<number, string>(),
      errors: [{ code: "config-unreadable", message: String(err) }],
      seen,
    }
    cache.set(found, failed)
    return failed
  }

  let cfg: Config
  try {
    cfg = JSON.parse(raw) as Config
  } catch (err) {
    const failed: LoadedConfig = {
      path: found, dir, logPath, mtimeMs: st.mtimeMs,
      cfg: {}, parsedRules: [], parsedDefault: null, entryKeys: new Map<number, string>(),
      errors: [{ code: "config-malformed", message: String(err) }],
      seen,
    }
    cache.set(found, failed)
    return failed
  }

  if (cfg.hooks !== undefined) {
    const valid = Array.isArray(cfg.hooks) && cfg.hooks.every((h) => VALID_HOOKS.includes(h))
    if (!valid) {
      errors.push({
        code: "hooks-invalid",
        message: `hooks must be an array drawn from: ${VALID_HOOKS.join(", ")}`,
      })
      delete cfg.hooks
    }
  }

  if (cfg.delivery !== undefined && cfg.delivery !== "system" && cfg.delivery !== "entry") {
    errors.push({
      code: "delivery-invalid",
      message: `delivery must be "system" or "entry", got: ${String(cfg.delivery)}`,
    })
    delete cfg.delivery
  }

  const parsedRules: ParsedRule[] = []
  for (let i = 0; i < (cfg.rules ?? []).length; i++) {
    const r = cfg.rules![i]!
    try {
      parsedRules.push(parseRule(r, i))
    } catch (err) {
      errors.push({ code: "rule-invalid", message: String(err), ruleIndex: i })
    }
  }

  let parsedDefault: ParsedRule | null = null
  if (cfg.default) {
    try {
      parsedDefault = parseRule({ ...cfg.default }, -1)
    } catch (err) {
      errors.push({ code: "default-invalid", message: String(err) })
    }
  }

  const loaded: LoadedConfig = {
    path: found, dir, logPath, mtimeMs: st.mtimeMs,
    cfg, parsedRules, parsedDefault, errors, seen,
    entryKeys: assignEntryKeys(parsedRules),
  }
  cache.set(found, loaded)
  return loaded
}

function validateSpecFields(spec: MatchSpec | undefined, label: string): void {
  if (spec === undefined) return
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new Error(`${label} must be an object`)
  }
  const raw = spec as Record<string, unknown>
  for (const key of ["providerID", "providerIDGlob", "modelID", "modelIDGlob", "agent", "agentGlob", "variant", "variantGlob"] as const) {
    const v = raw[key]
    if (v !== undefined && typeof v !== "string") {
      throw new Error(`${label}.${key} must be a string`)
    }
  }
}

function parseRule(rule: Rule, index: number): ParsedRule {
  if (rule.mode !== "append" && rule.mode !== "replace") {
    throw new Error(`unknown mode: ${String((rule as { mode: unknown }).mode)}`)
  }
  validateSpecFields(rule.match, "match")
  validateSpecFields(rule.except, "except")
  if (rule.position !== undefined && rule.position !== "start" && rule.position !== "end") {
    throw new Error(`unknown position: ${String((rule as { position: unknown }).position)}`)
  }
  const hasPrompt = typeof rule.prompt === "string"
  const hasFile = typeof rule.promptFile === "string"
  if (hasPrompt === hasFile) {
    throw new Error("rule must have exactly one of prompt or promptFile")
  }
  const parsed: ParsedRule = {
    raw: rule,
    index,
    match: compileMatch(rule.match),
    mode: rule.mode,
    position: rule.position ?? "end",
  }
  if (rule.except !== undefined) parsed.except = compileMatch(rule.except)
  if (rule.prompt !== undefined) parsed.prompt = rule.prompt
  if (rule.promptFile !== undefined) parsed.promptFile = rule.promptFile
  return parsed
}

export function resolvePromptText(rule: ParsedRule, configDir: string): string {
  if (rule.prompt !== undefined) return rule.prompt
  if (rule.promptFile === undefined) {
    throw new Error("rule has no prompt source")
  }
  const filePath = isAbsolute(rule.promptFile)
    ? rule.promptFile
    : resolve(configDir, rule.promptFile)
  return readFileSync(filePath, "utf8")
}

export function clearCache(): void {
  cache.clear()
}

const VALID_HOOKS: readonly HookKind[] = ["context", "compaction", "generate", "title"]

/**
 * Which session hooks the plugin acts on. Falls back to the default when the
 * config's hooks field is missing or was invalidated at load time. An empty
 * array is honored: it disables the plugin on every request kind.
 */
export function hookKinds(cfg: Config): HookKind[] {
  if (Array.isArray(cfg.hooks)) return cfg.hooks
  return ["context"]
}

/**
 * Which delivery mechanism the plugin uses. Defaults to entry mode; an
 * invalid value is stripped at load time and also falls back to entry.
 */
export function deliveryOf(cfg: Config): Delivery {
  return cfg.delivery === "system" ? "system" : "entry"
}

function configCandidates(projectDir: string): string[] {
  const env = process.env.OPENCODE_SYSTEM_PROMPT_CONFIG
  return [
    env,
    join(projectDir, ".opencode", "system-prompts.json"),
    join(homedir(), ".config", "opencode", "system-prompts.json"),
    join(homedir(), ".opencode", "system-prompts.json"),
  ].filter((p): p is string => typeof p === "string" && p.length > 0)
}
