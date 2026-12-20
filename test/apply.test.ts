import { describe, it, expect } from "bun:test"
import { applyRule } from "../src/apply"
import type { ParsedRule } from "../src/types"

const part = (text: string) => ({ type: "text", text })

function rule(opts: Partial<ParsedRule> & Pick<ParsedRule, "mode" | "position">): ParsedRule {
  return {
    raw: { mode: opts.mode },
    index: 0,
    match: {},
    prompt: "x",
    ...opts,
  } as ParsedRule
}

describe("applyRule", () => {
  it("append/end pushes to the end", () => {
    const out = { system: [part("base")] }
    applyRule(rule({ mode: "append", position: "end" }), "added", out)
    expect(out.system).toEqual([part("base"), part("added")])
  })

  it("append/start unshifts to the start", () => {
    const out = { system: [part("base")] }
    applyRule(rule({ mode: "append", position: "start" }), "added", out)
    expect(out.system).toEqual([part("added"), part("base")])
  })

  it("replace clears the array and inserts", () => {
    const out = { system: [part("a"), part("b"), part("c")] }
    applyRule(rule({ mode: "replace", position: "end" }), "fresh", out)
    expect(out.system).toEqual([part("fresh")])
  })

  it("multiple rules stack in order", () => {
    const out = { system: [part("base")] }
    applyRule(rule({ mode: "append", position: "end" }), "1", out)
    applyRule(rule({ mode: "append", position: "end" }), "2", out)
    expect(out.system).toEqual([part("base"), part("1"), part("2")])
  })

  it("replace after append wipes the appended content", () => {
    const out = { system: [part("base")] }
    applyRule(rule({ mode: "append", position: "end" }), "added", out)
    applyRule(rule({ mode: "replace", position: "end" }), "fresh", out)
    expect(out.system).toEqual([part("fresh")])
  })

  it("append after replace preserves the replacement plus the append", () => {
    const out = { system: [part("base")] }
    applyRule(rule({ mode: "replace", position: "end" }), "fresh", out)
    applyRule(rule({ mode: "append", position: "end" }), "extra", out)
    expect(out.system).toEqual([part("fresh"), part("extra")])
  })
})
