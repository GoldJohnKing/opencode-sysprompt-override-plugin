# Readable Entry Keys for Instruction-Update Notices

Date: 2026-12-26
Status: approved, not implemented

## Intent

In `entry` mode the TUI shows `Instructions updated: api/sysprompt-override.0` when the text of a rule changes. The number is the rule index. It does not say which provider, model, variant, or agent the rule covers. This change derives the entry key from the `match` fields of the rule. The notice then reads `Instructions updated: api/sysprompt-override.zhipuai-coding-plan.glm-5.4_high`.

## Constraints

These facts come from the OpenCode v2.6.7 source.

- Core builds the notice text as `Instructions updated: ` plus the changed source keys (`packages/core/src/session/message-updater.ts`). The TUI shows that text as is. The plugin cannot change the prefix.
- Core derives the source key of an entry as `api/<key>` (`packages/core/src/session/instruction-entry.ts`). The plugin cannot remove the `api/` namespace.
- The endpoint `session.instructions.entry.put` validates the key against `^[a-z0-9][a-z0-9._-]*$` (`packages/schema/src/instruction-entry.ts`, `packages/protocol/src/groups/session.ts`). The allowed characters are lowercase letters, digits, `.`, `_`, and `-`. The first character is a letter or a digit. `/`, `#`, uppercase letters, spaces, and non-ASCII characters fail validation.
- The same key appears in the model prompt as `<context key="<key>">` and in the update narration.
- TUI plugin slots do not cover the session timeline. A TUI plugin cannot replace the notice row.

## Approaches

1. Describe the current model of the session (provider, model, variant). Rejected. The key changes when the user switches between two models that one rule covers. Each switch then produces an extra notice.
2. Describe the `match` fields of the rule. Chosen. The key is the same for every session that the rule covers, so a model switch under one rule produces no notice. The key also names the rule, which is the question that the notice must answer.
3. Keep the index and add a TUI plugin that renders the notice. Rejected. No slot covers the notice row.
4. An upstream `description` field on entries. Out of scope. It can remove the `api/` prefix. It is a possible later request to OpenCode.

## Design

Key rule for each rule in `rules`:

1. Start with the prefix `sysprompt-override`.
2. Add one segment for each field that `match` sets. The order is `providerID` (or `providerIDGlob`), `modelID` (or `modelIDGlob`), `variant` (or `variantGlob`), then `agent` (or `agentGlob`).
3. Join segments with `.`. Join the model segment and the variant segment with `_`.
4. In a glob value, show `*` and `?` as `any`. A wildcard that touches a letter or a digit gets a `-` between them, so `qwen*` gives `qwen-any`. A value with wildcards only (for example `"*"`) sets no constraint and adds no segment.
5. Sanitize each segment: lowercase it, then replace each run of characters outside `a-z`, `0-9`, `.`, `_`, `-` with `-`. Drop a segment that has no letter or digit after this step. A match value that is not a string adds no segment.
6. If no segment remains, the key is `sysprompt-override` with no suffix.

Other rules:

- If two or more rules compute the same key, the rules form a collision group. Append `.` plus the sanitized file name of `promptFile` to each file rule in the group. The file name is the part after the last `/` or `\`. If it has no letter or digit, use `<index>`. Append `.inline-<index>` to each inline rule in the group. If two keys are still equal, append `.<index>` to each. Then walk the rules in declared order with a set of taken keys. When the key of a rule is already taken, append `.<n>` with `n` equal to the index of the rule, and increase `n` until the key is free. This step keeps every key unique, because a discriminated key can equal the key of a rule in another group. The plugin detects collision groups at config load over all rules, so a key does not depend on the rules that match one session.
- A match value that is not a string makes the rule invalid. `loadConfigIfChanged` reports `rule-invalid` for each of the eight match fields.
- The `default` rule keeps the key `sysprompt-override.default`.
- An entry belongs to the plugin when its key is `sysprompt-override` or starts with `sysprompt-override.`. Update the filters in `syncSession` and `removeAllEntries`.
- `system` mode does not change.

Examples:

| `match` | Notice |
|---|---|
| `{ "providerID": "zhipuai-coding-plan", "modelID": "glm-5.4", "variant": "high" }` | `Instructions updated: api/sysprompt-override.zhipuai-coding-plan.glm-5.4_high` |
| `{ "modelIDGlob": "glm-*" }` | `Instructions updated: api/sysprompt-override.glm-any` |
| `{ "providerID": "anthropic", "agent": "build" }` | `Instructions updated: api/sysprompt-override.anthropic.build` |
| no `match`, `{}`, or `{ "modelIDGlob": "*" }` | `Instructions updated: api/sysprompt-override` |
| `default` | `Instructions updated: api/sysprompt-override.default` |

## Consequences

- OpenCode sorts entries by key. In `entry` mode the `<context>` blocks in the system prompt are in key order, not in declared order. Matching, values, updates, and removals do not depend on order. A rule without `match` has the shortest key and comes first. The README "Precedence" section gets one sentence about this.
- The first sync after the upgrade removes each old key and puts each new key. Each existing session shows one notice that lists both keys.
- If two matching rules give conflicting instructions and the user depends on declared order, the user must merge the two prompts into one file.

## Non-goals

- `/`, `#`, Chinese, or any character outside the key schema.
- The `Instructions updated: ` prefix and the `api/` namespace.
- Keys in `system` mode.

## Verification plan

- Unit tests for the key builder: each field alone, all fields, globs with `*` and `?`, wildcard-only values, sanitization, the bare key, a collision group of file rules, a collision group with an inline rule, and the default rule.
- The entry tests use the new keys. One test covers ownership of the bare key in `syncSession` and `removeAllEntries`.
- The README documents the key format and the key order in `entry` mode. The smoke script asserts the new `<context key>` value.
- `make test` passes.