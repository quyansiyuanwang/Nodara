# Migrating RecognizerFramework workflows

> 中文版：[recognizer-framework-migration.zh.md](recognizer-framework-migration.zh.md)

This guide compares the RecognizerFramework workflow document with Nodara's
`schema_version: "2.1"` document and records the conversion of
`D:\oprenv\opr\res\SkyFire.json` to
[`examples/skyfire.json`](../examples/skyfire.json).

## 1. Protocol at a glance

| Concern | RecognizerFramework | Nodara |
|---|---|---|
| Document shape | `{ "begin", "globals", "jobs" }` | `{ "schema_version", "id", "metadata", "nodes", "edges", "variables" }` |
| Node identity | Object key under `jobs` | `nodes[].id` |
| Node type | `type`: `ROI`, `OCR`, `Input`, `System`, `Overload`, `Calculate` | Namespaced `type`, e.g. `core.Log`, `vision.TemplateMatch` |
| Control flow | `next` plus inline `before` / `after` hooks | Explicit control edges with `branch` |
| Loops | Any `next` may point backwards | Graph must be acyclic; `core.Subworkflow` expresses repetition |
| Configuration | Nested objects such as `roi`, `input`, `system` | Flat `config` object validated by the node descriptor |
| Variables | Executor return values only | Workflow variables, `{{template}}` interpolation and typed config resolution |
| Permissions | Framework-global behaviour | Per-node permissions, policy and approval |
| Schema | `generated.schema.json` from Pydantic models | Composed workflow schema from installed node descriptors |

## 2. Execution model

RecognizerFramework is an imperative state machine. It runs the current job,
executes `before` tasks, then `after.success` / `after.failure` / `after.always`,
applies `delay.pre` and `delay.post`, and finally follows `next`. `limits`
counts executions per job across the whole run, and `Overload` deep-merges a
parent job definition into a child.

Nodara is a declarative DAG. The engine computes a topological order, activates
nodes through control edges, evaluates edge guards, and executes each activated
node once. A node can carry `delay_before_ms` / `delay_after_ms`, `retry`, a
`condition`, and success/failure branches. The graph itself must not contain a
cycle.

`core.Subworkflow` bridges the two models. It runs an inline workflow document
once or repeatedly (`iterations`, `while`, `until`) inside the parent run. The
nested run shares the parent's pause/cancel control, event stream, artefact
store, policy, approvals, audit log and node budget. Parent variables seed the
nested scope, and the nested scope merges back after each iteration. This keeps
the outer graph acyclic while preserving the original loop semantics.

## 3. Field mapping

| RecognizerFramework | Nodara equivalent | Notes |
|---|---|---|
| `begin` | `core.Start` plus the first control edge | Exactly one `core.Start` is required. |
| `jobs.<name>` | `nodes[]` with a stable `id` | Keep the original names as ids where possible. |
| `description` | `label` or `metadata` | `label` is shown in the editor. |
| `next: "X"` | Control edge to `X` with `branch: "always"` | Omitted `branch` already means always. |
| `next: { success, failure }` | Two control edges with `branch: "success"` / `"failure"` | The failure edge handles the node error without `continue_on_error`. |
| `after.success: [X]` | Control edge from the node to `X` on success | The original runs `X` inline; Nodara activates it as the next graph node. |
| `after.failure: [X]` | Failure edge to `X` | |
| `after.always: [X]` | Success and failure edges to `X` (or a merge node) | Nodara has no single always-hook field. |
| `before.tasks: [X]` | Control edge `X` → node | The original runs `X` before the job; Nodara makes it a predecessor. |
| `before.ignore_errors` | `continue_on_error` or a failure edge | Decide per workflow. |
| `delay.pre` | `delay_before_ms` | Milliseconds. |
| `delay.post` | `delay_after_ms` | Milliseconds. |
| `limits.maxCount` | `core.Subworkflow.iterations` | For a job that was the loop driver; otherwise unroll or use a loop body. |
| `limits.maxFailure` / `maxSuccess` | `retry` / failure edges | Not an exact counter equivalent; restructure the loop body if the distinction matters. |
| `limits.exit` | Failure or success edge to the exit node | Empty `exit` usually means "stop"; map it to `core.End`. |
| `Overload` | Inline the merged definition | Deep-merge the parent and child objects at conversion time. |
| `globals.debug` / `logConfig` | Runtime logging configuration | There is no workflow-level log file field. |
| `$schema` | Nodara workflow schema URL | Editors use it for completion. |

## 4. Node type mapping

| RecognizerFramework | Nodara | Notes |
|---|---|---|
| `System` / `Delay` | `system.Delay` with `duration_ms` | |
| `System` / `Log` | `core.Log` with `message` and `level` | |
| `System` / `Paste` | `system.Clipboard` + `windows.Input.Keyboard` (`ctrl+v`) | |
| `Input` / `Keyboard` | `windows.Input.Keyboard` (`keys`, `action`, `hold_ms`) | |
| `Input` / `Mouse` | `windows.Input.Mouse` (`action`, `x`, `y`, `duration_ms`) | |
| `Input` / `Text` | `windows.Input.Text` | |
| `Calculate` | `core.Calculate` or `core.CalculateMany` | |
| `ROI` / `DetectOnly` | `windows.Desktop.Capture` (or `windows.Window.Capture`) + `vision.TemplateMatch` | |
| `ROI` / `MoveMouse` | Capture + `vision.TemplateMatch` + `windows.Input.Mouse` (`action: "click"`) | |
| `ROI.image.confidence` | `vision.TemplateMatch.threshold` | ZNCC versus the original confidence metric; treat as approximate. |
| `ROI.region` | `vision.TemplateMatch.region_x/y/width/height` | With a full-screen capture these coordinates are screen coordinates. |
| `ROI.image.path` | `vision.TemplateMatch.template` | Absolute paths are preserved. |

## 5. SkyFire job mapping

| Original job | Converted Nodara structure |
|---|---|
| `EnterDelay` | `system.Delay` 1000 ms. |
| `ClickUnfired-PC` | Friend body: full-screen capture → `vision.TemplateMatch` for `unfired--2-3.png` (threshold 0.88, region 120/290/1400/830) → `windows.Input.Mouse` click at `unfired.center_x` / `center_y` (5 ms). Success continues to the wing check; failure sets `unfired_found=false` and ends the friend iteration. |
| `CheckEnterd-PC` | Friend body: capture after an 80 ms delay → `vision.TemplateMatch` for `wing--2-3.png` (threshold 0.7, region 780/65/130/130). Success fires; failure sets `unfired_found=true` and ends the iteration so the next friend is tried. |
| `Fire-PC` | `windows.Input.Keyboard` `keys: "f"`, `delay_before_ms: 350`, `delay_after_ms: 10` (the 10 ms post delay is inherited from the `Fire` base job). |
| `Exit-PC` | `windows.Input.Keyboard` `keys: "esc"`, `delay_before_ms: 10`, `delay_after_ms: 500`. |
| `NextPage-PC` | Page body: `windows.Input.Keyboard` `keys: "c"`, `delay_before_ms: 50`, `delay_after_ms: 1000`; the page body is repeated by `pages.iterations = 20`. |
| `Fire`, `Exit`, `NextPage`, `LeftClick` | Inlined into the friend/page bodies. |
| `CheckEnterd`, `ClickUnfired` | Base definitions inlined through `Overload`. |
| `Flower` | Unused by the original graph; omitted. |

The outer `pages` node is a `core.Subworkflow` with `iterations: "{{max_pages}}"`
and `max_pages = 20` (from `NextPage-PC.limits.maxCount`). Its body resets
`unfired_found`, runs the `friends` subworkflow, presses `c`, and ends. The
`friends` subworkflow uses `iterations: "{{max_friends_per_page}}"` and
`while: "unfired_found"`, so it stops as soon as the unfired template is no
longer found and the page flips.

## 6. Known differences and limits

- The original friend loop is unbounded. The conversion caps one page at
  `max_friends_per_page = 20`; a page with more unfired friends flips early.
- The original `confidence` and Nodara's ZNCC `threshold` are different metrics.
  The converted values (0.88 and 0.7) are the closest direct mapping and may
  need tuning against the actual game build.
- The conversion captures the full primary display and lets
  `vision.TemplateMatch` crop the original ROI. This keeps `center_x` /
  `center_y` in screen coordinates; a region-only capture would require adding
  the capture origin back.
- `globals.debug` and `logConfig` have no workflow-level equivalent; configure
  runtime logging instead.
- `limits.maxFailure` and `maxSuccess` are not used by SkyFire. A future script
  that depends on them needs an explicit counter in the loop body.
- `simulate` lists only top-level nodes. The nested capture, vision and input
  nodes are authorised and audited at runtime.
- `core.Subworkflow` is limited to eight nesting levels. SkyFire uses two.
- The workflow requires `screen.capture`, `vision.analyze` and `input.control`
  approvals unless the runtime is started with `--allow-all`.

## 7. Validate and run

```powershell
cd Nodara-Core
cargo run -p nodara-cli -- validate --in-process ..\examples\skyfire.json
cargo run -p nodara-cli -- simulate --in-process ..\examples\skyfire.json
cargo run -p nodara-cli -- run --in-process --allow-all ..\examples\skyfire.json
```

The last command performs real screen captures, template matches and key/mouse
input. Keep the game window in the foreground and verify the coordinates before
running it.
