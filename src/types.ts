export type Mode = "append" | "replace"
export type Position = "start" | "end"
export type HookKind = "context" | "compaction" | "generate" | "title"
export type Delivery = "system" | "entry"

export interface MatchSpec {
  providerID?: string
  providerIDGlob?: string
  modelID?: string
  modelIDGlob?: string
  agent?: string
  agentGlob?: string
  variant?: string
  variantGlob?: string
}

export interface Rule {
  match?: MatchSpec
  except?: MatchSpec
  mode: Mode
  position?: Position
  prompt?: string
  promptFile?: string
}

export interface Config {
  lenient?: boolean
  hooks?: HookKind[]
  delivery?: Delivery
  default?: Omit<Rule, "match">
  rules?: Rule[]
}

export interface ModelLike {
  providerID: string
  id: string
  variant?: string | undefined
}

/**
 * Structural subset of OpenCode V2's SystemPart. The plugin only reads the
 * text of existing parts and appends text parts, so cache and metadata stay
 * opaque.
 */
export interface SystemPart {
  type: "text"
  text: string
  cache?: unknown
  metadata?: Record<string, unknown> | undefined
}

export interface ErrorEvent {
  timestamp: string
  path?: string
  ruleIndex?: number
  code: string
  message: string
}

export interface CompiledMatch {
  providerID?: string
  modelID?: string
  agent?: string
  variant?: string
  providerIDRegex?: RegExp
  modelIDRegex?: RegExp
  agentRegex?: RegExp
  variantRegex?: RegExp
}

export interface ParsedRule {
  raw: Rule
  index: number          // -1 for the synthetic default rule
  match: CompiledMatch   // empty object {} = match-all
  except?: CompiledMatch // populated fields exclude; absent or empty = no exclusion
  mode: Mode
  position: Position
  prompt?: string
  promptFile?: string
}
