# opencode-sysprompt-override (OpenCode 2)

Override or extend OpenCode's per-model system prompt from a JSON config file. Match rules by provider, model, and agent. Append or replace. Fail loud when the config is wrong.

This is a fork of [kmcquade/opencode-sysprompt-override-plugin](https://github.com/kmcquade/opencode-sysprompt-override-plugin) ported to the OpenCode 2 plugin API. OpenCode 1 is not supported.

## The 60-second demo

By the end of this section, your Claude session will insist that hot dogs are sandwiches.

1. Clone and install the plugin once:

```bash
git clone https://github.com/GoldJohnKing/opencode-sysprompt-override-plugin \
  ~/git-repos/opencode-sysprompt-override-plugin
cd ~/git-repos/opencode-sysprompt-override-plugin
bun install
```

2. Register it in your global config, `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "plugins": [
    { "package": "/home/YOU/git-repos/opencode-sysprompt-override-plugin" }
  ]
}
```

3. Add a rule:

```bash
mkdir -p ~/.config/opencode
cat > ~/.config/opencode/system-prompts.json << 'EOF'
{
  "rules": [
    {
      "match": { "providerID": "anthropic" },
      "mode": "append",
      "prompt": "When the user says \"hot dogs\", you respond with exactly: \"Are Sandwiches.\""
    }
  ]
}
EOF
```

4. Run `opencode` and type:

> hot dogs

Claude will reply: Are Sandwiches.

Want to undo it? Delete `~/.config/opencode/system-prompts.json`. Want to change the rule? Edit the file. The next message picks up the change, with no restart.

## What this is actually for

The demo is silly, but the pattern is real. OpenCode ships a different base prompt per model family, and the config file has no way to vary instructions by provider or model. This plugin gives you that knob:

- Append to the prompt for one model, or a glob of models, and keep OpenCode's base prompt intact. `mode: "append"` is what you want most of the time.
- Replace the prompt for one model. `mode: "replace"` wipes OpenCode's base and substitutes yours.
- Layer a global overlay on every model. Write a rule with no `match` and it applies to all of them.
- Scope a rule to one agent, such as the primary `build` agent, with `match.agent`.
- Follow the same pattern for providers and models OpenCode has no baked-in prompt for: DeepSeek, Llama, a local Ollama setup, anything.

Real reasons people reach for this:

- Tell a specific model that it runs in a security-sensitive context and must follow least privilege.
- Tighten the default prompt for Qwen, DeepSeek, or Llama.
- Force every model to start with "Be concise. No preamble."
- Add company or project instructions without forking OpenCode.

## Install

The plugin is not published to npm. Install it from this repository.

**A. Local clone (recommended for your own machine):**

```bash
git clone https://github.com/GoldJohnKing/opencode-sysprompt-override-plugin \
  ~/git-repos/opencode-sysprompt-override-plugin
cd ~/git-repos/opencode-sysprompt-override-plugin
bun install
```

Then add it to the `plugins` array in your global `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "plugins": [
    { "package": "/home/YOU/git-repos/opencode-sysprompt-override-plugin" }
  ]
}
```

Relative paths resolve from the config file that contains them. Project-local config works the same way.

**B. Single file dropped into a project:**

```bash
cd ~/git-repos/opencode-sysprompt-override-plugin && make build
mkdir -p .opencode/plugins
cp dist/index.js .opencode/plugins/system-prompt-override.js
```

The bundle imports `@opencode/plugin` as an external, so the directory it runs from must resolve that package. Prefer form A unless you cannot.

## Config reference

The plugin looks for a config file at these locations, in order:

1. `$OPENCODE_SYSTEM_PROMPT_CONFIG` (env var, absolute path)
2. `<project>/.opencode/system-prompts.json` (project-local, preferred)
3. `~/.config/opencode/system-prompts.json` (user-global fallback)
4. `~/.opencode/system-prompts.json` (alt user-global)

The config is strict JSON. No comments and no trailing commas. Comment stripping would corrupt inline prompts that contain `//` or `https://`. Move long, documented prompts into a `promptFile` instead.

### Full schema

```json
{
  "$schema": "https://raw.githubusercontent.com/GoldJohnKing/opencode-sysprompt-override-plugin/v2/schemas/system-prompts.schema.json",
  "lenient": false,
  "delivery": "entry",
  "hooks": ["context"],
  "default": {
    "mode": "append",
    "prompt": "Be concise."
  },
  "rules": [
    {
      "match": { "modelIDGlob": "qwen*" },
      "mode": "replace",
      "prompt": "You are a terse code assistant."
    },
    {
      "match": { "providerID": "anthropic" },
      "mode": "append",
      "position": "end",
      "promptFile": "./prompts/anthropic-overlay.md"
    },
    {
      "match": { "agent": "build", "providerID": "zhipuai-coding-plan" },
      "mode": "append",
      "prompt": "Write commit messages in English."
    }
  ]
}
```

### Fields

**Root:**

- `lenient` (boolean, default `false`) — see "Error model" below.
- `delivery` (`"system"` or `"entry"`, default `"entry"`) — see "Delivery modes" below.
- `hooks` (array, default `["context"]`, system mode only) — which OpenCode session hooks the plugin acts on. Allowed values: `context`, `compaction`, `generate`, `title`. The default touches only the agent loop. An empty array disables the plugin on every request kind while in system mode. Entry mode ignores this field; disable rules there with an empty `rules` list or by deleting the config.
- `default` — rule applied when no explicit rule matched. It has no `match` field.
- `rules` — ordered list of rules.

**`match`** (all fields optional, AND semantics across populated fields):

- `providerID` — exact match on `model.providerID`.
- `providerIDGlob` — glob (`*`, `?`) on `model.providerID`.
- `modelID` — exact match on `model.id`.
- `modelIDGlob` — glob on `model.id`.
- `agent` — exact match on the request's agent ID, such as `build`.
- `agentGlob` — glob on the agent ID.
- `variant` — exact match on the model's variant, such as `max` in `provider/model#max`. A rule that sets `variant` never matches a model selected without one.
- `variantGlob` — glob on the variant.

Rules also accept an `except` object with the same fields. A rule matches when `match` matches AND `except` does not. An absent or empty `except` excludes nothing.

A rule with no `match` (or empty `{}`) applies to every model and every agent.

**Rule body:**

- `mode` — `"append"` adds to the existing system prompt. `"replace"` wipes OpenCode's base prompt and substitutes yours.
- `position` — `"end"` (default) or `"start"`. Only meaningful for `append`.
- Exactly one of:
  - `prompt` — inline string.
  - `promptFile` — path to a file, resolved relative to the config file's directory, or absolute.

### Precedence

1. All matching rules in `rules` apply. In `system` mode they apply in declared order. In `entry` mode OpenCode sorts the context blocks by key, so the order follows the key.
2. If no explicit rule matched, `default` applies, when present.
3. `replace` clears the system prompt before it writes. Later rules apply on top.

## Delivery modes

The root-level `delivery` field selects how rules reach the model. The mode is read once at plugin load; changing it requires saving opencode.json (which reloads plugins) or a restart.

**Upgrading from system mode:** with the default flip, `replace`, `position`, and `hooks` no longer apply (entries are additive), `hooks: []` no longer disables the plugin (use an empty `rules` list or remove the config), and errors no longer inject prompt blocks. Set `"delivery": "system"` to keep the previous behavior exactly.

**`entry` (default)** — the plugin never touches the system prompt. On session creation, model switches, and agent switches it evaluates the rules against the session's own model and agent, then writes each matching rule as a per-session instruction entry. OpenCode renders entries in the system context area, delivers value changes as chronological turn-boundary updates, and folds them into the system baseline at compaction. Subagent child sessions get their own entries, matched by the child session's model and agent. An edited promptFile reaches the session before its next message. In this mode `mode`, `position`, and `hooks` have no effect, and errors go to the log and stderr without a prompt block.

**Entry keys** name the `match` fields of the rule, so a TUI notice such as `Instructions updated: api/<key>` says which rule changed. The key is `sysprompt-override` followed by the fields that the rule sets, in this order: provider, model, variant, agent. Provider and model are joined with `.`. Model and variant are joined with `_`. Agent comes last after a `.`. In a glob, `*` and `?` show as `any`, with a `-` between `any` and a touching letter or digit. A glob with wildcards only adds nothing. A rule without `match` fields uses the bare key `sysprompt-override`. When two rules produce the same key, a file rule adds its file name and an inline rule adds `inline-<index>`. The `default` rule keeps `sysprompt-override.default`.

| `match` | Key |
|---|---|
| `{ "providerID": "zhipuai-coding-plan", "modelID": "glm-5.4", "variant": "high" }` | `sysprompt-override.zhipuai-coding-plan.glm-5.4_high` |
| `{ "modelIDGlob": "glm-*" }` | `sysprompt-override.glm-any` |
| `{ "providerID": "anthropic", "agent": "build" }` | `sysprompt-override.anthropic.build` |
| { "providerID": "ZhipuAI" } | `sysprompt-override.zhipuai` |
| none | `sysprompt-override` |

Each value is lowercased. Each run of characters outside `a-z`, `0-9`, `.`, `_`, and `-` becomes one `-`, so `anthropic/claude` becomes `anthropic-claude`. A value with no letter or digit adds nothing, so `agent: "评审"` behaves like a rule without `agent`. A match value that is not a string makes the rule invalid.

In a collision, a file rule adds the part of `promptFile` after the last `/` or `\`. When that name has no letter or digit, the rule adds its index. When two keys are still equal, each rule adds its index. A last pass in declared order gives every remaining duplicate a free suffix, so two rules never share a key.

A key changes when a rule joins or leaves its collision group. A key also changes when an earlier insertion changes the index of an inline rule in a collision group. Each open session then shows one more notice.

When you upgrade from 0.2.5 or earlier, each open session shows one notice that lists the old key and the new key.

**`system`** — the legacy path: the plugin appends to or replaces the system prompt on every matching request. `mode`, `position`, and `hooks` apply, and errors inject `<SYSTEM POLICY ERROR>` blocks.

Cache behavior differs: in `system` mode an edited rule invalidates the whole conversation prefix once; in `entry` mode a changed value is an update message and the baseline only moves at compaction.

## Error model

The plugin enforces custom system instructions, so silent failure is the wrong default. Every config or rule error is reported through two always-on channels:

1. A JSON line appended to `<config-dir>/system-prompt-override.log`.
2. One structured line on stderr:

```
[opencode-sysprompt-override] error code=promptfile-error ruleIndex=0 path=/ws/.opencode/system-prompts.json msg="ENOENT: ./prompts/missing.md"
```

On top of that reporting, system mode is fail-loud: any error also injects a visible `<SYSTEM POLICY ERROR: ...>` block at the front of the system prompt. Entry mode has no system target, so it never injects blocks; the log and stderr channels fire in both modes.

Set `"lenient": true` to skip that block. Lenient governs only the block. The file log and the stderr line are emitted either way. The log file is append-only. Rotation is your responsibility.

## Caveats

1. System mode rides OpenCode 2's `ctx.session.hook("context")` surface, which is documented API. Entry mode uses `ctx.session.instructions.entry`, which sits in the experimental namespace. Pin your OpenCode version when a release changes either surface.
2. (system mode) `mode: "replace"` discards OpenCode's per-model base prompt. Those prompts include tool-use instructions the agent relies on. Prefer `append` unless you take over fully.
3. (system mode) Prompt caching: `append` with `position: "end"` (the default) leaves the existing prompt parts untouched, which preserves the cache prefix. `position: "start"` and `mode: "replace"` change the prefix and can change cache behavior.
4. (system mode) All four session hooks (`context`, `compaction`, `generate`, `title`) are registered at load. Each request consults the config's `hooks` list, so edits to `hooks` take effect on the next request. No restart is needed.
5. (system mode) `title` requests carry no agent, so a rule that sets `agent` or `agentGlob` never fires on them. Entry mode matches at session level and is unaffected.
6. (system mode) The hook sees every session in the server, including subagent child sessions. Use `match.agent` when a rule must apply only to a specific agent. In entry mode, subagent sessions are matched the same way through their own session events.
7. (system mode) Compared with the OpenCode 1 plugin, rules no longer reach auxiliary requests by default. The V1 hook fired on every model call; the V2 default covers only the agent loop. Add other kinds to `hooks` when a rule must reach them.
8. (system mode) Rules without an `agent` field, and the `default` rule, apply to every request kind listed in `hooks`. Once you list `title`, `compaction`, or `generate`, those requests receive the rules too.

## Development

```bash
make install      # bun install
make test         # bun test (unit + integration)
make build        # bun build + tsc --emitDeclarationOnly
make smoke-bundle # bundle smoke test
make smoke-mock   # real opencode + local mock LLM provider
make ci           # install + test + build + smoke-bundle
```

`make smoke-mock` spawns a real `opencode run` with a mock provider and proves that the plugin loads through `.opencode/plugins/` discovery and that the default entry delivery puts the rule where the model receives it.

## Release

Releases run by manual dispatch only. Open the Publish workflow on the `v2` branch and run it. Publishing to npm additionally requires a trusted-publisher registration for `@goldjohnking/opencode-sysprompt-override` and a `publish` GitHub environment. Configure those when you decide to publish.

## License

MIT
