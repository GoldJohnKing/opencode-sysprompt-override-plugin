export type Mode = "append" | "replace"
export type Position = "start" | "end"
export type HookKind = "context" | "compaction" | "generate" | "title"

export interface MatchSpec {
  providerID?: string
  providerIDGlob?: string
  modelID?: string
  modelIDGlob?: string
  agent?: string
  agentGlob?: string
}

export interface Rule {
  match?: MatchSpec
  mode: Mode
  position?: Position
  prompt?: string
  promptFile?: string
}

export interface Config {
  lenient?: boolean
  hooks?: HookKind[]
  default?: Omit<Rule, "match">
  rules?: Rule[]
}

export interface ModelLike {
  providerID: string
  id: string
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
  providerIDRegex?: RegExp
  modelIDRegex?: RegExp
  agentRegex?: RegExp
}

export interface ParsedRule {
  raw: Rule
  index: number          // -1 for the synthetic default rule
  match: CompiledMatch   // empty object {} = match-all
  mode: Mode
  position: Position
  prompt?: string
  promptFile?: string
}
