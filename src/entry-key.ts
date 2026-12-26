import type { ParsedRule } from "./types"

/** Stem of every instruction entry key the plugin owns. */
export const ENTRY_KEY_STEM = "sysprompt-override"

/** Key of the `default` rule. It never collides with a rule key in one session. */
export const DEFAULT_ENTRY_KEY = ENTRY_KEY_STEM + ".default"

const WILDCARDS_ONLY = /^[*?]+$/
const DISALLOWED = /[^a-z0-9._-]+/g
const HAS_LETTER_OR_DIGIT = /[a-z0-9]/

/** Lowercases `value` and folds each run of characters outside the key
 * schema into one dash. Returns "" when no letter or digit remains, so the
 * caller can drop the segment. */
export function sanitizeSegment(value: string): string {
  const cleaned = value.toLowerCase().replace(DISALLOWED, "-")
  return HAS_LETTER_OR_DIGIT.test(cleaned) ? cleaned : ""
}

/** Segment for one match field. An exact string wins over a glob. A glob made
 * of wildcards only constrains nothing and yields no segment. */
function fieldSegment(exact: unknown, glob: unknown): string | undefined {
  if (typeof exact === "string") return sanitizeSegment(exact)
  if (typeof glob !== "string") return undefined
  if (WILDCARDS_ONLY.test(glob)) return undefined
  return sanitizeSegment(wildcardsToAny(glob))
}

/** `*` and `?` become `any`. A dash keeps `any` apart from a touching letter
 * or digit, and drops out next to `.`, `_`, another dash, or the edge, so
 * `glm-*` gives `glm-any` and `qwen*` gives `qwen-any`. */
function wildcardsToAny(glob: string): string {
  return glob
    .toLowerCase()
    .replace(/[*?]+/g, "-any-")
    .replace(/-+/g, "-")
    .replace(/([._])-any/g, "$1any")
    .replace(/any-([._])/g, "any$1")
    .replace(/^-any(?=-|$)/, "any")
    .replace(/(^|[._-])any-$/, "$1any")
}

/** Key derived from the `match` fields a rule sets. Reads only `rule.raw`. */
export function baseEntryKey(rule: ParsedRule): string {
  const match = rule.raw.match ?? {}
  const provider = fieldSegment(match.providerID, match.providerIDGlob)
  const model = fieldSegment(match.modelID, match.modelIDGlob)
  const variant = fieldSegment(match.variant, match.variantGlob)
  const agent = fieldSegment(match.agent, match.agentGlob)

  const parts: string[] = []
  if (provider) parts.push("." + provider)
  if (model) parts.push("." + model)
  if (variant) parts.push((model ? "_" : ".") + variant)
  if (agent) parts.push("." + agent)
  return ENTRY_KEY_STEM + parts.join("")
}

/** The part after the last path separator, sanitized; the rule index when
 * nothing readable remains. */
function fileDiscriminator(promptFile: string, index: number): string {
  const name = promptFile.slice(Math.max(promptFile.lastIndexOf("/"), promptFile.lastIndexOf("\\")) + 1)
  return sanitizeSegment(name) || String(index)
}

/** Final key for every rule, keyed by `rule.index`. Rules that share a base
 * key form a collision group and get a discriminator, decided over all rules
 * so a key never depends on which rules match one session. */
export function assignEntryKeys(rules: ReadonlyArray<ParsedRule>): Map<number, string> {
  const groups = new Map<string, ParsedRule[]>()
  for (const rule of rules) {
    const base = baseEntryKey(rule)
    const group = groups.get(base)
    if (group) group.push(rule)
    else groups.set(base, [rule])
  }

  // Key after the group pass: the base key, or the base key plus a discriminator.
  const keyed = new Map<ParsedRule, string>()
  for (const [base, group] of groups) {
    if (group.length === 1) {
      keyed.set(group[0]!, base)
      continue
    }
    const discriminated = new Map<ParsedRule, string>()
    for (const rule of group) {
      const suffix =
        typeof rule.raw.promptFile === "string"
          ? fileDiscriminator(rule.raw.promptFile, rule.index)
          : `inline-${rule.index}`
      discriminated.set(rule, `${base}.${suffix}`)
    }
    for (const rule of group) {
      const key = discriminated.get(rule)!
      const shared = group.some((other) => other !== rule && discriminated.get(other) === key)
      keyed.set(rule, shared ? `${key}.${rule.index}` : key)
    }
  }

  // A discriminated key can equal the key of a rule in another group, and an
  // index suffix can equal a file name. Settle each clash in declared order so
  // every rule keeps its own entry.
  const result = new Map<number, string>()
  const taken = new Set<string>()
  for (const rule of rules) {
    let key = keyed.get(rule)!
    if (taken.has(key)) {
      let n = rule.index
      while (taken.has(`${key}.${n}`)) n++
      key = `${key}.${n}`
    }
    taken.add(key)
    result.set(rule.index, key)
  }
  return result
}

/** True when an entry key belongs to this plugin: the bare stem, anything
 * under it, and the legacy index keys. */
export function ownsEntryKey(key: string): boolean {
  return key === ENTRY_KEY_STEM || key.startsWith(ENTRY_KEY_STEM + ".")
}
