# Instructions-Entry Delivery Mode Design

Date: 2026-12-20
Status: implemented on branch v2 (2026-12-20)

## Intent

Add a second delivery mode to the plugin. In `entry` mode the plugin never mutates the system prompt. It puts each matching rule's text into the session's instruction entries through `ctx.session.instructions.entry`, riding the same machinery OpenCode uses for AGENTS.md: baseline rendering in the system context, updates delivered as chronological turn-boundary messages, folding at compaction, removal announcements.

The default is `entry`; `"delivery": "system"` opts back into the legacy system-prompt mutation. The mode is root-level: `"delivery": "system" | "entry"`. Configs without the field switch to entry mode on upgrade — a breaking change, marked in the release commit.

## Why

- Cache: in `system` mode an edited rule invalidates the whole conversation prefix once. In `entry` mode a changed value is a chronological update; the baseline only moves at compaction, which rewrites the prompt anyway.
- Subagents: instruction entries are per session. `session.created` carries `parentID`, so child sessions are one check away; their agent and model come from `SessionInfo`. Rules gain subagent coverage by matching on the child session's own model and agent.
- Strength: the baseline renders inside the system context area, stronger than a mid-conversation user message.

## Goals

- `delivery` root field, default `entry`; `system` restores the legacy behavior for configs that opt in.
- In `entry` mode: on `session.created`, `session.model.selected`, and `session.agent.selected` events, evaluate the rules against the session's model and agent, then put one entry per matching rule and remove entries for rules that stopped matching.
- On every prompt admission (the `prompt` hook), re-check the config (mtime cache as today) and sync changed values, so an edited promptFile reaches the session as an update before the next turn. This mirrors the AGENTS.md update timing.
- Entry keys are namespaced per rule index: `sysprompt-override.<index>` and `sysprompt-override.default`.
- Existing match fields, glob handling, and config discovery carry over unchanged; matching input is the session's `SessionInfo` model ref and agent instead of the per-request event.

## Non-goals

- No mixed mode (some rules in system, some as entries); the field is root-level.
- The `hooks` field is ignored in `entry` mode (no session hooks fire; the `prompt` hook is internal to the sync).
- No system-prompt error-block injection in `entry` mode; errors go to the log file and stderr as always.

## Decisions

- Sync is stateless per session: list entries, diff, put or remove. Survives service restarts without in-memory state.
- `delivery` is read at plugin setup like `hooks`; changing it requires an opencode.json save (plugin reload) or a restart.
- `reportError` keeps the log and stderr channels in both modes; the fail-loud block requires a system mutation and is disabled in `entry` mode.

## Open item (verify during implementation)

The exact first-put semantics: whether a new key enters the system baseline immediately or arrives as a chronological update that compaction later folds. Either is acceptable; the e2e probe records which one happens.

Resolution (verified 2026-12-20): a first put renders immediately in the system context area as a `<context key="sysprompt-override.N">` block; changed values arrive as chronological turn-boundary updates, and compaction folds them later.

## Verification plan

- Unit/integration: fake plugin context capturing event subscriptions, session info lookups, and entry puts/removes. Scenarios: session created matching a rule, model switch between rules, subagent child session (parentID set), config edit before a prompt, removal on model switch away.
- Real e2e: marker rule in entry mode, a fresh `opencode run` echoes the directive; a subagent dispatched from the live session echoes it too; an edit between turns updates the text the model recites.
