# Node reference

> 中文版：[nodes.zh.md](nodes.zh.md)

This is the catalogue of the node types the default build ships: seven core
nodes, three system nodes, three input nodes, four window nodes, desktop capture
and screenshot indexing, two vision nodes, and mail digest. A deployment can add more by installing plugins — call
`GET /api/v1/node-types`, or run `nodara-cli simulate <workflow>` to see which node
types a document needs — and the published workflow schema grows with them.

Each entry lists the ports, the policy behaviour and every configuration key.
The same information is machine-readable from `GET /api/v1/node-types`, and
[`docs/schema.md`](schema.md#5-node-descriptor) explains the descriptor fields.

## How to read an entry

* **Ports** — `in`/`out` port names and their abstract value types
  (`any`, `string`, `number`, `object`, `image`, `window`). Edges connect an
  output to an input; when no port is named, `out` → `in` is assumed.
* **Policy** — a node with permissions is *privileged*. Under the default
  policy privileged nodes require an operator approval before they run; with
  `--allow-all` everything runs, and with an allowlist everything not listed is
  refused. Permissions are also what `--safe` (agent) and `--allow` (CLI) act
  on.
* **Required** — a required key must be present or validation reports `WF142`.
  A key with a default is usually optional.
* **Templates** — any string value accepts `{{variable}}` interpolation.

### Permissions and the default policy

| Permission | Nodes | Default policy |
|---|---|---|
| `input.control` | `windows.Input.Keyboard`, `windows.Input.Text`, `windows.Input.Mouse` | approval required |
| `window.control` | `windows.Window.Focus` | approval required |
| `screen.capture` | `windows.Desktop.Capture`, `windows.Window.Capture` | approval required |
| `clipboard` | `system.Clipboard` | approval required |
| `process.execute` | `system.Command` | approval required |
| `vision.analyze` | `vision.TemplateMatch`, `vision.Ocr` | approval required |
| — | `core.*`, `system.Delay`, `windows.Window.Find` | allowed |

### Summary

| Node type | Category | Ports | Permission |
|---|---|---|---|
| `core.Start` | Core | out `out` | — |
| `core.End` | Core | in `in` | — |
| `core.Log` | Core | in `in` → out `out` | — |
| `core.Calculate` | Core | in `in` → out `result` | — |
| `core.CalculateMany` | Core | in `in` → out `out` | — |
| `core.SetVariable` | Core | in `in` → out `out` | — |
| `core.Subworkflow` | Core | in `in` → out `out` | — |
| `system.Delay` | System | in `in` → out `out` | — |
| `system.Clipboard` | System | in `in` → out `out` | `clipboard` |
| `system.Command` | System | in `in` → out `out`, `stderr`, `exit_code`, `success`, `pid` | `process.execute` |
| `windows.Input.Keyboard` | Input | in `in` → out `out` | `input.control` |
| `windows.Input.Text` | Input | in `in` → out `out` | `input.control` |
| `windows.Input.Mouse` | Input | in `in` → out `out` | `input.control` |
| `windows.Window.Find` | Window | in `in` → out `window` | — |
| `windows.Window.Wait` | Window | in `in` → out `window` | — |
| `windows.Window.Focus` | Window | in `in` → out `out` | `window.control` |
| `windows.Window.Capture` | Window | in `in` → out `artifact` | `screen.capture` |
| `windows.Desktop.Capture` | Desktop | in `in` → out `artifact` | `screen.capture` |
| `desktop.ScreenshotIndex` | Desktop | out `digest` | `desktop.list` |
| `vision.TemplateMatch` | Vision | in `in` → out `match` | `vision.analyze` |
| `vision.Ocr` | Vision | in `in` → out `text` | `vision.analyze` |
| `mail.Digest` | Mail | in `digest` → out `message`, `delivery` | `mail.send` |

## Core

### `core.Start` — Start

Entry point of the workflow. Every runnable document needs exactly one
(`WF120` when missing, `WF121` when there are several). It takes no
configuration.

* Ports: out `out` (any)
* Policy: always allowed

```json
{ "id": "start", "type": "core.Start", "label": "Start" }
```

### `core.End` — End

Terminates the workflow. A document that must terminate needs one (`WF122`).

* Ports: in `in` (any)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `code` | integer | no | `0` | Process exit code reported by the runtime when the workflow finishes. |

```json
{ "id": "end", "type": "core.End", "config": { "code": 0 } }
```

### `core.Log` — Log

Writes a message to the run log and the event stream. The message is also
published on the `out` port, which makes it useful for chaining.

* Ports: in `in` (any) → out `out` (string)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `message` | string | **yes** | — | Message template; supports `{{variable}}` interpolation. Example: `Hello, {{name}}!` |
| `level` | string | no | `info` | Log severity: `debug`, `info`, `warn` or `error`. |

```json
{ "id": "greet", "type": "core.Log",
  "config": { "message": "Hello, {{name}}!", "level": "info" } }
```

### `core.Calculate` — Calculate

Evaluates an arithmetic and comparison expression against the run scope and
publishes the result as a variable. Supports `+`, `-`, `*`, `/`, `%`, `^`,
comparisons and `&&`/`||`.

* Ports: in `in` (any) → out `result` (number)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `expression` | string | **yes** | — | Arithmetic expression; may read other variables. Examples: `2 + 2 * 3`, `{{price}} * {{quantity}}` |
| `output_var` | string | **yes** | — | Variable the result is published under, e.g. `answer`. |

```json
{ "id": "compute", "type": "core.Calculate",
  "config": { "expression": "2 + 2 * 3", "output_var": "answer" } }
```

### `core.CalculateMany` — Calculate Many

Evaluates named arithmetic expressions in array order. Each result is published
before the next expression is evaluated, so later expressions can reference
earlier names. Optional seed variables are available only during this node.

* Ports: in `in` (any) → out `out` (object)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `expressions` | array | **yes** | — | Ordered `{ "name", "expression" }` entries. At least one is required. |
| `variables` | object | no | `{}` | Numeric or boolean seed values available only while evaluating this node. |
| `output_var` | string | no | — | Optional variable receiving the complete result object. |

```json
{ "id": "compute", "type": "core.CalculateMany",
  "config": { "variables": { "offset": 2 },
              "expressions": [
                { "name": "base", "expression": "2 + 3" },
                { "name": "answer", "expression": "base * 4 + offset" }
              ],
              "output_var": "calculation" } }
```

### `core.SetVariable` — Set Variable

Publishes an arbitrary JSON value into the run scope. Strings support
`{{variable}}` interpolation, so this is also how a workflow normalises or
renames data.

* Ports: in `in` (any) → out `out` (any)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | string | **yes** | — | Variable name to publish the value under. |
| `value` | any | no | — | Value to store; any JSON value is accepted, strings interpolate. |

```json
{ "id": "remember", "type": "core.SetVariable",
  "config": { "name": "greeting", "value": "Hello, {{name}}!" } }
```

### `core.Subworkflow` — Subworkflow

Runs an inline workflow document once, or repeatedly, inside the current run.
The body is a complete workflow document (`id`, `core.Start`, `core.End`, nodes,
edges and variables). It shares the parent run's control, event stream, artefact
store, policy, approvals, audit log and node budget. Nested node and edge ids
are prefixed with `<node-id>#<iteration>/`, so events and audit records remain
distinguishable. Variables are seeded from the parent scope (parent values win
over the body's defaults) and merged back after every iteration.

The node itself is always allowed; every nested node is authorised individually.
Nesting is limited to eight levels. A nested failure fails this node, so a
`failure` edge can recover it. The `workflow` value is executed from the
authored configuration, not from the resolved template view; only `iterations`,
`while`, `until` and `output_var` are resolved against the parent scope.

Studio opens this node in a floating subworkflow panel. The panel renders the
inline body with the same canvas, node cards, ports and edges as the root
workflow, so its internal nodes look and navigate like external nodes. Nested
`core.Subworkflow` nodes open recursively, with a breadcrumb to walk back. The
panel is currently a read-only preview; edit the body through the configuration
JSON or the `workflow` field.

* Ports: in `in` (any) → out `out` (object: `iterations`, `nodes_executed`, `status`)
* Policy: always allowed (nested nodes keep their own permissions)

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `workflow` | object | **yes** | — | Complete inline workflow document with an `id`, a `core.Start` and a `core.End`. |
| `iterations` | integer | no | `1` | Maximum number of iterations, `1`–`100000`. Exact templates such as `{{max_pages}}` are accepted. |
| `while` | string | no | — | Expression evaluated before each iteration; a false result stops the loop. |
| `until` | string | no | — | Expression evaluated after each iteration; a true result stops the loop. |
| `output_var` | string | no | — | Optional variable receiving the summary object. |

```json
{ "id": "retry", "type": "core.Subworkflow",
  "config": {
    "workflow": {
      "id": "workflow.retry-body",
      "nodes": [
        { "id": "start", "type": "core.Start" },
        { "id": "tick", "type": "core.Calculate",
          "config": { "expression": "count + 1", "output_var": "count" } },
        { "id": "end", "type": "core.End" }
      ],
      "edges": [
        { "id": "e1", "kind": "control", "source": "start", "target": "tick" },
        { "id": "e2", "kind": "control", "source": "tick", "target": "end" }
      ],
      "variables": { "count": { "value": 0 } }
    },
    "iterations": 3,
    "output_var": "retry_result"
  } }
```

## System

### `system.Delay` — Delay

Waits for a fixed duration. The wait is interruptible: cancellation is observed
while sleeping, so `cancel` is prompt even during a long delay.

* Ports: in `in` (any) → out `out` (any)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `duration_ms` | integer | **yes** | `0` | How long to wait, in milliseconds. Minimum `0`. |

```json
{ "id": "wait", "type": "system.Delay", "config": { "duration_ms": 1500 } }
```

### `system.Clipboard` — Clipboard

Reads the clipboard into the run, or replaces its text.

* Ports: in `in` (any) → out `out` (string)
* Policy: **privileged** — permission `clipboard`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | string | **yes** | `read` | `read` or `write`. |
| `text` | string | when `action` is `write` | — | Text to place on the clipboard; supports `{{variable}}`. |
| `output_var` | string | no | — | Variable receiving the clipboard text when reading. |

```json
{ "id": "read_clip", "type": "system.Clipboard",
  "config": { "action": "read", "output_var": "clip" } }
```

### `desktop.ScreenshotIndex` — Index screenshots

`source` defaults to `sample`. Set it to `desktop` to list regular PNG, JPEG and WebP screenshot files directly on the host desktop. The `digest` output groups filenames by format. Images are never opened, moved or attached. Permission: `desktop.list`.

### `mail.Digest` — Deliver inventory

Connect the inventory text to the `digest` input. Set `delivery` to `preview` (default) to generate a local `.eml` without using the network, or `smtp` to submit the text via implicit TLS on port 465. The `message` output references the email file. The `delivery` output is `preview` or `smtp_accepted`; relay acceptance does not confirm inbox delivery. Permission: `mail.send`.

Set `NODARA_SMTP_HOST`, `NODARA_SMTP_USER`, `NODARA_SMTP_PASSWORD`, `NODARA_MAIL_FROM` and `NODARA_MAIL_TO` on the runtime host, never in the workflow. See [the runnable sample](../examples/screenshot-mail.json).

### `system.Command` — Command

Launches an external program or shell command and captures stdout, stderr and the
exit code. Cancellation and node timeouts are observed while the process runs;
both terminate the complete child process tree.

* Ports: in `in` (any) → out `out` (string, stdout), `stderr` (string),
  `exit_code` (number), `success` (boolean), `pid` (number)
* Policy: **privileged** — permission `process.execute`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `program` | string | **yes** | — | Executable to launch. With `shell` enabled this can also be a command or Windows built-in. |
| `args` | string[] | no | `[]` | Arguments passed to the program. |
| `cwd` | string | no | — | Working directory; blank uses the plugin process directory. |
| `env` | object | no | `{}` | Additional environment variables merged into the inherited environment. |
| `shell` | boolean | no | `true` | Use `cmd.exe /C` on Windows or `sh -c` elsewhere. Disable for direct execution. |
| `stdin` | string | no | — | Text written to process standard input; supports template interpolation. |
| `check_exit_code` | boolean | no | `true` | Fail the node on a non-zero exit. Disable to inspect output downstream. |
| `wait` | boolean | no | `true` | Wait for completion. Disable to launch in the background and return `pid`. |

```json
{
  "id": "command",
  "type": "system.Command",
  "config": {
    "program": "echo",
    "args": ["hello"],
    "shell": true,
    "check_exit_code": true,
    "wait": true
  },
  "result_var": "command_output",
  "result_port": "out"
}
```

## Input

All three input nodes are **privileged** (`input.control`) and send input to the
focused window.

### `windows.Input.Keyboard` — Keyboard

Sends a key or key chord.

* Ports: in `in` (any) → out `out` (string)
* Policy: **privileged** — permission `input.control`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `keys` | string | **yes** | — | Key or chord; modifiers and keys are joined with `+`. Examples: `ctrl+shift+s`, `win+i`, `enter` |
| `action` | string | no | `type` | `type` taps and releases, `press` holds the chord down, and `release` releases it. |
| `hold_ms` | integer | no | `0` | For `type`, delay between key-down and key-up. Minimum `0`. |
| `repeat` | integer | no | `1` | Number of times to send the chord; only valid with `action=type`. |
| `repeat_interval_ms` | integer | no | `0` | Delay between repeated `type` actions. |
| `focus` | boolean | no | `false` | Find and focus a target window before sending the key. |
| `background` | boolean | no | `false` | Send key messages without changing focus; requires a window selector and cannot be combined with `focus`. |
| `title` | string | no | — | Target window title when `focus` is true. |
| `class` | string | no | — | Target Win32 window class when `focus` is true. |
| `process` | string | no | — | Target executable name when `focus` is true, for example `notepad.exe`; case-insensitive. |
| `exact` | boolean | no | `false` | Require title, class and process name to match exactly. |
| `visible_only` | boolean | no | `true` | Search only visible windows. |

```json
{ "id": "open_settings", "type": "windows.Input.Keyboard",
  "config": { "keys": "win+i" } }
```

### `windows.Input.Text` — Text

Types literal text into the focused window.

* Ports: in `in` (any) → out `out` (string)
* Policy: **privileged** — permission `input.control`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `text` | string | **yes** | — | Literal text to type. |
| `interval_ms` | integer | no | `10` | Delay between keystrokes; `0` types as fast as the window accepts input. Minimum `0`. |
| `focus` | boolean | no | `false` | Find and focus a target window before typing. |
| `background` | boolean | no | `false` | Send text to the target window without changing focus; requires a selector and cannot be combined with `focus`. |
| `background_method` | string | no | `wm_char` | `wm_char` posts character messages; `set_text` replaces window text directly; `clipboard` pastes Ctrl+V and restores the previous clipboard value. |
| `paste_delay_ms` | integer | no | `100` | Time allowed for the target to process Ctrl+V before the previous clipboard value is restored. |
| `title` | string | no | — | Target window title when `focus` is true. |
| `class` | string | no | — | Target Win32 window class when `focus` is true. |
| `process` | string | no | — | Target executable name when `focus` is true, for example `notepad.exe`; case-insensitive. |
| `exact` | boolean | no | `false` | Require title, class and process name to match exactly. |
| `visible_only` | boolean | no | `true` | Search only visible windows. |

```json
{ "id": "type_note", "type": "windows.Input.Text",
  "config": { "text": "Hello from Nodara", "interval_ms": 10 } }
```

### `windows.Input.Mouse` — Mouse

Moves the cursor and synthesises mouse buttons. Absolute `x`/`y` are omitted for
clicking where the cursor already is.

* Ports: in `in` (any) → out `out` (object: `action`, `moved`, `foreground`)
* Policy: **privileged** — permission `input.control`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | string | **yes** | `click` | `move`, `click`, `double_click`, `right_click`, `middle_click`, `down`, `up` or `drag`. |
| `background` | boolean | no | `false` | Send mouse messages without moving the real cursor; requires a window selector and cannot be combined with `focus`. X/Y and drag coordinates are client coordinates in this mode. |
| `button` | string | no | `left` | `left`, `right` or `middle`. |
| `x` | integer | no | — | Target X; drag destination X. Treated as an offset when `relative` is true. |
| `y` | integer | no | — | Target Y; drag destination Y. Treated as an offset when `relative` is true. |
| `relative` | boolean | no | `false` | Treat X/Y as offsets from the current cursor. |
| `duration_ms` | integer | no | `0` | Click hold time or drag movement time; drag defaults to `300` ms. |
| `click_count` | integer | no | `1` | Number of clicks for `click`, `right_click` or `middle_click`; `double_click` always sends two. |
| `click_interval_ms` | integer | no | `100` | Delay between repeated clicks. |
| `double_click_interval_ms` | integer | no | `100` | Legacy fallback for `click_interval_ms`. |
| `start_x` | integer | no | — | Optional drag start X; uses the current cursor when omitted. |
| `start_y` | integer | no | — | Optional drag start Y; uses the current cursor when omitted. |
| `focus` | boolean | no | `false` | Find and focus a target window before performing the mouse action. |
| `title` | string | no | — | Target window title when `focus` is true. |
| `class` | string | no | — | Target Win32 window class when `focus` is true. |
| `process` | string | no | — | Target executable name when `focus` is true, for example `notepad.exe`; case-insensitive. |
| `exact` | boolean | no | `false` | Require title, class and process name to match exactly. |
| `visible_only` | boolean | no | `true` | Search only visible windows. |

```json
{ "id": "click_ok", "type": "windows.Input.Mouse",
  "config": { "action": "click", "x": 640, "y": 480 } }
```

## Window

### `windows.Window.Find` — Find Window

Locates exactly one window and publishes a record for later nodes. It reads only
window metadata, so it carries no permission.

* Ports: in `in` (any) → out `window` (window)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `title` | string | no | — | Window title to match; substring match unless `exact`. Examples: `Notepad`, `Settings` |
| `class` | string | no | — | Win32 window class name to match, e.g. `Notepad`. |
| `process` | string | no | — | Executable file name that owns the window, for example `notepad.exe`; case-insensitive. |
| `exact` | boolean | no | `false` | Require title, class and process name to match exactly. |
| `visible_only` | boolean | no | `true` | Ignore hidden windows while searching. |
| `foreground` | boolean | no | `false` | Use the foreground window; overrides title, class and process filters. |
| `output_var` | string | **yes** | — | Variable receiving the record: `handle`, `title`, `class`, `process`, `visible`, `rect`. |

```json
{ "id": "find", "type": "windows.Window.Find",
  "config": { "title": "Notepad", "output_var": "notepad" } }
```

### `windows.Window.Wait` — Wait for Window

Waits until a matching window appears or disappears, then publishes the last
matching record. The wait observes cancellation and fails with `E_TIMEOUT` after
the configured budget.

* Ports: in `in` (any) → out `window` (window)
* Policy: always allowed

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `title` | string | no | — | Window title to match. |
| `class` | string | no | — | Win32 window class to match. |
| `process` | string | no | — | Owning executable name, case-insensitive. |
| `exact` | boolean | no | `false` | Require supplied fields to match exactly. |
| `visible_only` | boolean | no | `true` | Ignore hidden windows while waiting. |
| `mode` | string | no | `appear` | `appear` waits for a match; `disappear` waits until no matching window remains. |
| `wait_timeout_ms` | integer | no | `10000` | Maximum time to wait. |
| `poll_interval_ms` | integer | no | `100` | Delay between window enumerations. |
| `output_var` | string | **yes** | — | Variable receiving the window record. |

```json
{ "id": "wait", "type": "windows.Window.Wait",
  "config": { "process": "notepad.exe", "wait_timeout_ms": 10000,
              "poll_interval_ms": 100, "output_var": "notepad" } }
```

### `windows.Window.Focus` — Focus Window

Brings a matched window to the foreground.

* Ports: in `in` (any) → out `out` (window)
* Policy: **privileged** — permission `window.control`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `title` | string | no | — | Window title to match; substring match unless `exact`. |
| `class` | string | no | — | Win32 window class name to match. |
| `process` | string | no | — | Executable file name that owns the window. |
| `exact` | boolean | no | `false` | Require title, class and process name to match exactly. |
| `visible_only` | boolean | no | `true` | Ignore hidden windows while searching. |
| `foreground` | boolean | no | `false` | Use the foreground window; overrides title, class and process filters. |

```json
{ "id": "focus", "type": "windows.Window.Focus",
  "config": { "title": "Notepad" } }
```

### `windows.Window.Capture` — Capture Window

Captures a window and stores it as an image artefact that later vision nodes can
read by id.

* Ports: in `in` (any) → out `artifact` (image)
* Policy: **privileged** — permission `screen.capture`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `title` | string | no | — | Window title to match; substring match unless `exact`. |
| `class` | string | no | — | Win32 window class name to match. |
| `process` | string | no | — | Executable file name that owns the window. |
| `exact` | boolean | no | `false` | Require title, class and process name to match exactly. |
| `visible_only` | boolean | no | `true` | Ignore hidden windows while searching. |
| `foreground` | boolean | no | `false` | Use the foreground window; overrides title, class and process filters. |
| `output_var` | string | **yes** | — | Variable receiving the captured artefact metadata. |

```json
{ "id": "grab", "type": "windows.Window.Capture",
  "config": { "title": "Notepad", "output_var": "shot" } }
```

## Desktop

### `windows.Desktop.Capture` — Capture Desktop

Captures the whole primary display, or a rectangle of it.

* Ports: in `in` (any) → out `artifact` (image)
* Policy: **privileged** — permission `screen.capture`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `x` | integer | no | `0` | Left edge of the region, in screen pixels. |
| `y` | integer | no | `0` | Top edge of the region, in screen pixels. |
| `width` | integer | no | full display width | Width of the region in pixels. Minimum `1`. |
| `height` | integer | no | full display height | Height of the region in pixels. Minimum `1`. |
| `output_var` | string | **yes** | — | Variable receiving the captured artefact metadata. |

```json
{ "id": "grab", "type": "windows.Desktop.Capture",
  "config": { "x": 0, "y": 0, "width": 800, "height": 600, "output_var": "shot" } }
```

## Vision

### `vision.TemplateMatch` — Template Match

Locates a template image inside a captured frame using normalized
cross-correlation (ZNCC), and publishes the match.

* Ports: in `in` (any) → out `match` (object)
* Policy: **privileged** — permission `vision.analyze`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `frame` | string | **yes** | — | Artefact id from a capture node, or a path to an image file to search. |
| `template` | string | **yes** | — | Artefact id or image path of the template to find. |
| `threshold` | number | no | `0.8` | Minimum ZNCC score for a match; between `-1` and `1`. |
| `region_x` | integer | no | — | Left edge of an optional search region inside the frame; must be supplied with the other region fields. |
| `region_y` | integer | no | — | Top edge of the search region. |
| `region_width` | integer | no | — | Width of the search region. |
| `region_height` | integer | no | — | Height of the search region. |
| `fail_if_missing` | boolean | no | `false` | Fail the node when the best score is below the threshold instead of publishing `found=false`. |
| `output_var` | string | **yes** | — | Variable receiving `found`, `score`, `x`, `y`, `width`, `height`, `center_x`, `center_y`. |

```json
{ "id": "find_button", "type": "vision.TemplateMatch",
  "config": { "frame": "shot", "template": "C:/images/ok.png",
              "region_x": 100, "region_y": 80, "region_width": 640, "region_height": 480,
              "threshold": 0.85, "fail_if_missing": true, "output_var": "hit" } }
```

### `vision.Ocr` — OCR

Extracts text from an image through the configured OCR backend. OCR needs an
injected backend (`NODARA_OCR_COMMAND`); without one the node fails with a clear
"no backend" error rather than guessing.

* Ports: in `in` (any) → out `text` (string)
* Policy: **privileged** — permission `vision.analyze`

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `image` | string | **yes** | — | Artefact id from a capture node, or a path to an image file to read. |
| `language` | string | no | — | BCP-47 language tag passed to the backend when it supports one. Examples: `en-US`, `zh-CN` |
| `output_var` | string | **yes** | — | Variable receiving the recognised text. |

```json
{ "id": "read_text", "type": "vision.Ocr",
  "config": { "image": "shot", "language": "en-US", "output_var": "text" } }
```

## Adding node types

Install a plugin and its node types appear here — in the palette, in the agent's
capability list and in the published schema — after:

```bash
nodara-cli schema --plugin-dir path/to/plugins --out schema
```

See [node-authoring.md](../Nodara-Core/docs/node-authoring.md) for the
implementation and [schema.md](schema.md#10-writing-configuration-schemas-that-help-users)
for the configuration-schema conventions that produce good hints.
