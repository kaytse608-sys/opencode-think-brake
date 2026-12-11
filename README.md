# opencode-think-brake

A per-turn tool-call budget — a "think brake" — for OpenCode. It cuts the long tail of turns where the agent keeps investigating (reading files, grepping, searching the web) without producing anything, without hurting complex tasks.

The idea is inspired by DSH's think-brake (per-turn budgets, progressive convergence, a hard gate, task grading), but this is written from scratch for OpenCode's plugin API. **It contains no DSH code.**

> ⚠️ **Not yet tested in real OpenCode.** Both versions were verified against OpenCode's official docs and smoke-tested with bun (see [Verification](#verification)), but neither has run inside a real OpenCode session yet. After installing, try a task that makes the agent read many files and check that the steer and the block behave as described, then tune `CONFIG` to taste.

## Pick your version

| Your OpenCode | Use | Plugin form |
| --- | --- | --- |
| 1.x | `v1/` (v1.2) | Single file `think-brake.ts`, V1 plugin API (`@opencode-ai/plugin`) |
| 2.x | `v2/` (v2.0) | Directory `think-brake/index.ts`, V2 plugin API (`@opencode/plugin`) |

**V1 plugins do not run in OpenCode 2.x** (per the official migration guide), and v2.0 does not run in 1.x. Check with `opencode --version` first. The two versions have **identical logic** — same budgets, same four mechanisms, same steer text; only the plugin wiring differs.

> Do NOT use v1.1. It had a real bug: its hook used the nested form `tool: { execute: { before } }`, which OpenCode treats as registering a bogus custom tool named `execute`, so the brake never fired. v1.2 fixed it (flat string key `"tool.execute.before"`). v1.1 is not in this repo.

## How it works

Four layers, counted per turn. A turn ends at `session.idle`, which resets the budget:

| Layer | What happens |
| --- | --- |
| Per-turn budget | Counts tool calls. OpenCode plugins cannot see the model's reasoning characters, so the budget is by tool-call count, not reasoning length. |
| Progressive steering | At the soft limit, a steer message is inserted so the model sees it on its next request ("stop investigating, act or answer"). At most 2 steers per turn, only on level transitions. |
| Hard gate | Past the hard limit, read-only exploration tools are blocked by throwing an error: `read`, `grep`, `glob`, `list`, `webfetch`, `websearch`. |
| Repeat gate | The same tool with the same arguments is allowed twice; the 3rd identical call is blocked. |

**Writes / execution are never blocked**: `write`, `edit`, `apply_patch`, `bash` (and `shell` in v2) always pass. If the turn has used any write tool, it counts as a complex task and budgets are multiplied by 2.5.

Default budgets (tool calls per turn):

| | Soft limit (steer) | Hard limit (block read-only) |
| --- | --- | --- |
| Normal task | 15 | 30 |
| Complex task (writes used) | 38 | 75 |

## Install

### Plugin (mechanical layer)

```bash
# v1 — OpenCode 1.x, global (all projects):
cp v1/think-brake-plugin/think-brake.ts ~/.config/opencode/plugins/

# v2 — OpenCode 2.x, global (all projects):
cp -r v2/think-brake-plugin/think-brake ~/.config/opencode/plugins/

# ...or per-project instead of global:
# v1: cp v1/think-brake-plugin/think-brake.ts .opencode/plugins/
# v2: cp -r v2/think-brake-plugin/think-brake .opencode/plugins/
```

Restart OpenCode. Install paths use the plural `plugins/` (current official spelling). For v2 the plugin **must** be a directory (`plugins/think-brake/index.ts`); a bare file is skipped with a warning.

### Skill (instruction layer)

```bash
# global:
cp -r v1/think-brake-skill ~/.config/opencode/skills/think-brake
# (the v1 and v2 skills have the same content; either copy works)

# or per-project:
cp -r v1/think-brake-skill .opencode/skills/think-brake
```

Restart OpenCode; the model loads it automatically in relevant situations. The skill alone works; plugin + skill together work best.

## Configuration

Edit the `CONFIG` / `DEFAULT_CONFIG` at the top of the plugin file and restart. v2 also accepts `options` in `opencode.json(c)` under `plugins`, which override the file defaults:

```ts
const CONFIG = {
  mode: "auto",        // auto: steer + block | remind: steer only, never block | off: disabled
  softCalls: 15,       // soft limit: steer at this many calls
  hardCalls: 30,       // hard limit: block read-only tools at this many calls
  repeatLimit: 2,       // identical tool+args allowed this many times; blocked from the 3rd
  complexMultiplier: 2.5, // budget multiplier for complex tasks
  maxSteersPerTurn: 2,  // max steer messages per turn
}
```

Natural-language switches (skill layer): say "别压了" / "别想太多" / "简单点" to turn the brake off for the session; "恢复压制" / "仔细想" to turn it back on.

## Honest limitations

- **No reasoning-length budgets**: OpenCode plugins cannot see reasoning characters, so pure-thinking turns with no tool calls are invisible to the plugin; the skill layer constrains those.
- **Steering is best-effort**: the preferred path inserts a message mid-turn, but OpenCode locks the session while the model is executing, so the insert often fails. Undelivered steers are queued and delivered as an error on the next read-only call (auto mode only, blocking just that one exploration call; remind mode never blocks). The hard gate does not depend on steering — it blocks by throwing, regardless.
- **MCP tools are not intercepted**: `tool.execute.before` does not fire for MCP tools, only built-ins.
- **Not tested in real OpenCode yet** (see the note at the top).

## Verification

- **v1.2** checked item-by-item against OpenCode's official V1→V2 migration guide (`opencode.ai/docs/build/plugins/migrate-v1`): named export `export const ThinkBrake: Plugin`, flat key `"tool.execute.before"` receiving `(input, output)`, throw-to-block, `session.idle` as turn boundary, `client.session.prompt` with `path: { id }` + `body.parts`. Bun smoke test: hard block fired on the 30th call, writes passed, 3rd repeat blocked, idle reset worked.
- **v2.0** checked against the same migration guide and the official plugin Server API docs: `Plugin.define` + stable `id`, default export, `ctx.tool.hook("execute.before")` receiving a single mutable event (`event.tool` / `event.input`, throw-to-block), `ctx.event.subscribe()` with `session.idle` as turn boundary, `ctx.session.prompt({ sessionID, text, delivery })`, directory-form install. Bun smoke test, 23/23 passed: hard block on the 30th call, writes pass, 3rd repeat blocked, `session.idle` reset, queued steer delivered when prompt failed.
- Neither version has run inside a real OpenCode session.

## How to tell it's loaded

After starting OpenCode, check the logs for plugin load errors. Try a task that makes the model read 15+ files in one turn: a steer should appear around 15 calls, and read-only tools should be blocked with `[think-brake] 硬上限已到` around 30 calls. If nothing happens, check the files are under `plugins/` (plural), that you restarted, and that `opencode --version` matches the package you installed.

## v1.2 vs v2.0

Same logic; only the plugin wiring changed:

| | v1.2 (OpenCode 1.x) | v2.0 (OpenCode 2.x) |
| --- | --- | --- |
| Import | `import type { Plugin } from "@opencode-ai/plugin"` | `import { Plugin } from "@opencode/plugin"` |
| Export | `export const ThinkBrake: Plugin = async (...) => ({ ...hooks })` | `export default Plugin.define({ id: "think-brake", async setup(ctx) {...} })` |
| Tool hook | Flat string key `"tool.execute.before"` | `ctx.tool.hook("execute.before", (event) => ...)` |
| Events | `event` callback in returned object | `ctx.event.subscribe()` async iterator + `AbortController` |
| Steer | `client.session.prompt({ path: { id }, body: { parts, noReply } })` | `ctx.session.prompt({ sessionID, text, delivery: "steer" })` |
| Install | Single file `think-brake.ts` → `plugins/` | Directory `think-brake/index.ts` → `plugins/think-brake/` |
| Write tools | `bash` | `bash` and `shell` (renamed in V2) |

## License

MIT — see [LICENSE](LICENSE).
