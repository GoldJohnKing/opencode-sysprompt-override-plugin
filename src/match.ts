import type { ModelLike, ParsedRule, MatchSpec, CompiledMatch } from "./types"
import { globToRegex } from "./glob"

export function compileMatch(spec: MatchSpec | undefined): CompiledMatch {
  if (!spec) return {}
  const out: CompiledMatch = {}
  if (spec.providerID !== undefined) out.providerID = spec.providerID
  if (spec.modelID !== undefined) out.modelID = spec.modelID
  if (spec.agent !== undefined) out.agent = spec.agent
  if (spec.variant !== undefined) out.variant = spec.variant
  if (spec.providerIDGlob !== undefined) out.providerIDRegex = globToRegex(spec.providerIDGlob)
  if (spec.modelIDGlob !== undefined) out.modelIDRegex = globToRegex(spec.modelIDGlob)
  if (spec.agentGlob !== undefined) out.agentRegex = globToRegex(spec.agentGlob)
  if (spec.variantGlob !== undefined) out.variantRegex = globToRegex(spec.variantGlob)
  return out
}

function hasConstraints(m: CompiledMatch): boolean {
  return (
    m.providerID !== undefined || m.providerIDRegex !== undefined ||
    m.modelID !== undefined || m.modelIDRegex !== undefined ||
    m.agent !== undefined || m.agentRegex !== undefined ||
    m.variant !== undefined || m.variantRegex !== undefined
  )
}

/** AND semantics across populated fields; a spec with no fields matches all. */
function specMatches(m: CompiledMatch, model: ModelLike, agent?: string): boolean {
  const agentSet = m.agent !== undefined || m.agentRegex !== undefined
  if (agentSet && agent === undefined) return false
  if (m.agent !== undefined && m.agent !== agent) return false
  if (m.agentRegex !== undefined && agent !== undefined && !m.agentRegex.test(agent)) return false

  const variantSet = m.variant !== undefined || m.variantRegex !== undefined
  if (variantSet && model.variant === undefined) return false
  if (m.variant !== undefined && m.variant !== model.variant) return false
  if (m.variantRegex !== undefined && model.variant !== undefined && !m.variantRegex.test(model.variant)) return false

  if (m.providerID !== undefined && m.providerID !== model.providerID) return false
  if (m.providerIDRegex !== undefined && !m.providerIDRegex.test(model.providerID)) return false
  if (m.modelID !== undefined && m.modelID !== model.id) return false
  if (m.modelIDRegex !== undefined && !m.modelIDRegex.test(model.id)) return false
  return true
}

export function matches(rule: ParsedRule, model: ModelLike, agent?: string): boolean {
  if (!specMatches(rule.match, model, agent)) return false
  if (rule.except !== undefined && hasConstraints(rule.except) && specMatches(rule.except, model, agent)) return false
  return true
}