import type { ModelLike, ParsedRule, MatchSpec, CompiledMatch } from "./types"
import { globToRegex } from "./glob"

export function compileMatch(spec: MatchSpec | undefined): CompiledMatch {
  if (!spec) return {}
  const out: CompiledMatch = {}
  if (spec.providerID !== undefined) out.providerID = spec.providerID
  if (spec.modelID !== undefined) out.modelID = spec.modelID
  if (spec.agent !== undefined) out.agent = spec.agent
  if (spec.providerIDGlob !== undefined) out.providerIDRegex = globToRegex(spec.providerIDGlob)
  if (spec.modelIDGlob !== undefined) out.modelIDRegex = globToRegex(spec.modelIDGlob)
  if (spec.agentGlob !== undefined) out.agentRegex = globToRegex(spec.agentGlob)
  return out
}

export function matches(rule: ParsedRule, model: ModelLike, agent?: string): boolean {
  const m = rule.match
  const agentSet = m.agent !== undefined || m.agentRegex !== undefined
  if (agentSet && agent === undefined) return false
  if (m.agent !== undefined && m.agent !== agent) return false
  if (m.agentRegex !== undefined && agent !== undefined && !m.agentRegex.test(agent)) return false
  if (m.providerID !== undefined && m.providerID !== model.providerID) return false
  if (m.providerIDRegex !== undefined && !m.providerIDRegex.test(model.providerID)) return false
  if (m.modelID !== undefined && m.modelID !== model.id) return false
  if (m.modelIDRegex !== undefined && !m.modelIDRegex.test(model.id)) return false
  return true
}
