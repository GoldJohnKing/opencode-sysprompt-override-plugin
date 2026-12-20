import type { ParsedRule, SystemPart } from "./types"

function part(text: string): SystemPart {
  return { type: "text", text }
}

export function applyRule(
  rule: ParsedRule,
  text: string,
  output: { system: SystemPart[] },
): void {
  if (rule.mode === "replace") {
    output.system.splice(0, output.system.length, part(text))
    return
  }
  if (rule.position === "start") {
    output.system.unshift(part(text))
    return
  }
  output.system.push(part(text))
}
