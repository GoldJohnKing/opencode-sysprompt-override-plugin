# V2 Port Design

Date: 2026-12-20
Status: implemented on branch v2 (2026-12-20)

## Intent

Port this plugin from the OpenCode 1 plugin API to the OpenCode 2 plugin API. Keep the config file format and the observable behavior. Drop all V1 support. The owner runs the result on OpenCode v2.6.5 through a local path in his global config. The release chain stays, but it fires only on manual dispatch. The npm trusted publisher registration happens later, when the owner decides to publish.

## Goals

- Run on OpenCode 2: a `Plugin.define` entry that registers hooks through `ctx.session.hook` inside `setup`.
- Keep the `system-prompts.json` format: `rules`, `match`, `mode`, `position`, `prompt`, `promptFile`, `default`, `lenient`.
- Keep the config discovery order, the mtime hot reload, the fail-loud error model, and the JSONL log.
- Add optional `agent` and `agentGlob` match fields. The V2 hook event carries `event.agent`. V1 could not match on it.
- Add an optional root-level `hooks` array. The default is `["context"]`. The allowed values are `context`, `compaction`, `generate`, and `title`.
- Port the test suite to the new system part shape. `bun test` passes. Keep every existing test scenario; change only the system part shape and the hook invocation shape.
- Port `scripts/smoke-mock.ts` to OpenCode 2. It starts a real OpenCode with a mock provider, loads the plugin, and asserts the nonce reaches the system prompt.
- Load TypeScript directly through `package.json` exports, with no build step for daily use.
- Rename the package to `@goldjohnking/opencode-sysprompt-override`.
- Keep the release chain. Change `publish.yml` to manual dispatch only (`workflow_dispatch`), and release from the `v2` branch in `.releaserc.json`.

## Non-goals

- No V1 support. Remove `@opencode-ai/plugin` and the V1 entry shape.
- No automatic publish on push. The owner dispatches a release by hand after npm trusted publishing is configured for `@goldjohnking/opencode-sysprompt-override`. That npm registration stays outside this port.
- Delete `scripts/smoke-live.ts`. It needs a real Anthropic API key and was a manual step. Write a V2 version if the need returns.
- No `preserveDynamic` flag for replace mode. That feature request stays open upstream.

## Anti-goals

- Do not change the meaning of an existing `system-prompts.json`. A V1 config file must work unchanged, except for the new optional fields.
- Never let an exception escape a hook into OpenCode.

## Constraints

- Peer dependency: `@opencode/plugin` at `^2.2.7` or newer.
- Toolchain: bun 1.5 for install, test, and build.
- Keep the strict TypeScript settings in `tsconfig.json`.

## Approaches

1. Rewrite the entry and the apply layer only (chosen). `src/index.ts` moves to `Plugin.define` plus `ctx.session.hook`. `src/apply.ts` and `src/errors.ts` operate on system part objects. The config, match, glob, and log modules stay as they are. This is the smallest diff, and it keeps the error model and the tests.
2. Write a new small plugin that reuses only the config format. Rejected. It drops the error model, the logging, and the test assets.
3. Dual-generation export (`{ id, server, setup }`). Rejected. The owner asked to drop V1.

## Decisions

- Hook scope: register `context` only by default. V1 fired on every model call because one hook covered all calls. V2 splits them into separate hooks. The config `hooks` array opts in to the others.
- Match fields: `agent` and `agentGlob` are optional and combine with the existing fields by AND semantics. A rule without `agent` matches all agents, same as V1.
- System parts: `append` pushes a new `{ type: "text", text }` part. `position: "start"` unshifts one. `replace` splices the array down to one part. Error blocks unshift as text parts.
- Model identity: match `model.id` and `model.providerID` from the hook event. Ignore the `variant` field.
- Config base: `ctx.location.directory` replaces the V1 `ctx.directory` for the project-local config path.
- Title requests carry no `agent` field, so a rule that sets `agent` never matches them.

## Left to the builder

- Test file layout and case list.
- README rewrite extent.
