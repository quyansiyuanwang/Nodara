# 迁移 RecognizerFramework 工作流

> English: [recognizer-framework-migration.md](recognizer-framework-migration.md)

本文对比 RecognizerFramework 的工作流文档与 Nodara 的 `schema_version: "2.1"` 文档，并记录
`D:\oprenv\opr\res\SkyFire.json` 到 [`examples/skyfire.json`](../examples/skyfire.json) 的转换。

## 1. 协议总览

| 关注点 | RecognizerFramework | Nodara |
|---|---|---|
| 文档结构 | `{ "begin", "globals", "jobs" }` | `{ "schema_version", "id", "metadata", "nodes", "edges", "variables" }` |
| 节点标识 | `jobs` 下的对象键 | `nodes[].id` |
| 节点类型 | `type`：`ROI`、`OCR`、`Input`、`System`、`Overload`、`Calculate` | 带命名空间的 `type`，如 `core.Log`、`vision.TemplateMatch` |
| 控制流 | `next` 加内联 `before` / `after` 钩子 | 显式控制边加 `branch` |
| 循环 | 任意 `next` 都可以指回前面的任务 | 图必须无环；用 `core.Subworkflow` 表达重复 |
| 配置 | `roi`、`input`、`system` 等嵌套对象 | 由节点描述符校验的扁平 `config` 对象 |
| 变量 | 只有执行器返回值 | 工作流变量、`{{模板}}` 插值与按字段类型的配置解析 |
| 权限 | 框架全局行为 | 逐节点权限、策略与审批 |
| Schema | 由 Pydantic 模型生成的 `generated.schema.json` | 由已安装节点描述符合成的 workflow schema |

## 2. 执行模型

RecognizerFramework 是命令式状态机：执行当前任务、`before` 任务，然后执行 `after.success` /
`after.failure` / `after.always`，应用 `delay.pre` 与 `delay.post`，最后沿 `next` 前进。`limits`
在整个运行中按任务累计执行次数，`Overload` 会把父任务定义深合并进子任务。

Nodara 是声明式 DAG。引擎先计算拓扑序，再通过控制边激活节点、求值边守卫，每个被激活的节点只执行一次。
节点可以带 `delay_before_ms` / `delay_after_ms`、`retry`、`condition` 以及成功/失败分支；图本身不能有环。

`core.Subworkflow` 是两种模型的桥梁：它在父运行中执行一段内联工作流，执行一次或多次
（`iterations`、`while`、`until`）。嵌套运行共享父运行的暂停/取消控制、事件流、产物存储、策略、审批、
审计与节点预算；父变量作为种子进入嵌套作用域，每轮结束后再合并回来。因此外层图仍然无环，同时保留
原脚本的循环语义。

## 3. 字段映射

| RecognizerFramework | Nodara 等价物 | 说明 |
|---|---|---|
| `begin` | `core.Start` 加第一条控制边 | 必须恰好有一个 `core.Start`。 |
| `jobs.<name>` | 带稳定 `id` 的 `nodes[]` | 尽量保留原任务名作为 id。 |
| `description` | `label` 或 `metadata` | `label` 会显示在编辑器中。 |
| `next: "X"` | 指向 `X` 的控制边，`branch: "always"` | 省略 `branch` 本来就是 always。 |
| `next: { success, failure }` | 两条控制边，分别 `branch: "success"` / `"failure"` | failure 边无需 `continue_on_error` 即可处理节点错误。 |
| `after.success: [X]` | 节点成功时指向 `X` 的控制边 | 原框架内联执行 `X`；Nodara 把 `X` 作为下一个图节点激活。 |
| `after.failure: [X]` | 指向 `X` 的 failure 边 | |
| `after.always: [X]` | 同时连 success 与 failure 边到 `X`（或先合并） | Nodara 没有单独的 always 钩子字段。 |
| `before.tasks: [X]` | 控制边 `X` → 当前节点 | 原框架在任务前执行 `X`；Nodara 把它变成前驱。 |
| `before.ignore_errors` | `continue_on_error` 或 failure 边 | 按具体工作流决定。 |
| `delay.pre` | `delay_before_ms` | 毫秒。 |
| `delay.post` | `delay_after_ms` | 毫秒。 |
| `limits.maxCount` | `core.Subworkflow.iterations` | 用于原来作为循环驱动的任务；其它情况可展开或放入循环体。 |
| `limits.maxFailure` / `maxSuccess` | `retry` / failure 边 | 不是精确的计数器等价物；若区分失败/成功次数，需要重构循环体。 |
| `limits.exit` | 指向退出节点的 success/failure 边 | 空 `exit` 通常表示停止；映射到 `core.End`。 |
| `Overload` | 转换时内联合并后的定义 | 在转换阶段深合并父子对象。 |
| `globals.debug` / `logConfig` | runtime 日志配置 | 没有工作流级日志文件字段。 |
| `$schema` | Nodara workflow schema URL | 编辑器用它提供补全。 |

## 4. 节点类型映射

| RecognizerFramework | Nodara | 说明 |
|---|---|---|
| `System` / `Delay` | `system.Delay`，配置 `duration_ms` | |
| `System` / `Log` | `core.Log`，配置 `message` 与 `level` | |
| `System` / `Paste` | `system.Clipboard` + `windows.Input.Keyboard`（`ctrl+v`） | |
| `Input` / `Keyboard` | `windows.Input.Keyboard`（`keys`、`action`、`hold_ms`） | |
| `Input` / `Mouse` | `windows.Input.Mouse`（`action`、`x`、`y`、`duration_ms`） | |
| `Input` / `Text` | `windows.Input.Text` | |
| `Calculate` | `core.Calculate` 或 `core.CalculateMany` | |
| `ROI` / `DetectOnly` | `windows.Desktop.Capture`（或 `windows.Window.Capture`）+ `vision.TemplateMatch` | |
| `ROI` / `MoveMouse` | 捕获 + `vision.TemplateMatch` + `windows.Input.Mouse`（`action: "click"`） | |
| `ROI.image.confidence` | `vision.TemplateMatch.threshold` | ZNCC 与原框架置信度不是同一指标，只能近似映射。 |
| `ROI.region` | `vision.TemplateMatch.region_x/y/width/height` | 配合全屏捕获时，这些坐标就是屏幕坐标。 |
| `ROI.image.path` | `vision.TemplateMatch.template` | 保留绝对路径。 |

## 5. SkyFire 任务映射

| 原任务 | 转换后的 Nodara 结构 |
|---|---|
| `EnterDelay` | `system.Delay` 1000 ms。 |
| `ClickUnfired-PC` | friend 内联体：全屏捕获 → 对 `unfired--2-3.png` 做 `vision.TemplateMatch`（阈值 0.88，区域 120/290/1400/830）→ 在 `unfired.center_x` / `center_y` 用 `windows.Input.Mouse` 点击（5 ms）。成功继续检查光翼；失败把 `unfired_found=false` 并结束本轮。 |
| `CheckEnterd-PC` | friend 内联体：延迟 80 ms 后捕获 → 对 `wing--2-3.png` 做 `vision.TemplateMatch`（阈值 0.7，区域 780/65/130/130）。成功按 F；失败把 `unfired_found=true` 并结束本轮，下一轮继续尝试下一位好友。 |
| `Fire-PC` | `windows.Input.Keyboard`，`keys: "f"`，`delay_before_ms: 350`，`delay_after_ms: 10`（10 ms 后置延时继承自 `Fire` 基任务）。 |
| `Exit-PC` | `windows.Input.Keyboard`，`keys: "esc"`，`delay_before_ms: 10`，`delay_after_ms: 500`。 |
| `NextPage-PC` | page 内联体：`windows.Input.Keyboard`，`keys: "c"`，`delay_before_ms: 50`，`delay_after_ms: 1000`；page 内联体由 `pages.iterations = 20` 重复。 |
| `Fire`、`Exit`、`NextPage`、`LeftClick` | 内联进 friend/page 内联体。 |
| `CheckEnterd`、`ClickUnfired` | 通过 `Overload` 内联的基础定义。 |
| `Flower` | 原图未引用；省略。 |

外层 `pages` 是 `core.Subworkflow`，`iterations: "{{max_pages}}"`，`max_pages = 20`
（来自 `NextPage-PC.limits.maxCount`）。它的内联体先重置 `unfired_found`，运行 `friends` 子工作流，
按 `c` 翻页，然后结束。`friends` 子工作流使用 `iterations: "{{max_friends_per_page}}"` 和
`while: "unfired_found"`，因此一旦找不到未点火好友就停止，随后 page 内联体翻页。

## 6. 已知差异与限制

- 原脚本的好友循环没有上限。转换把单页上限设为 `max_friends_per_page = 20`；超过时提前翻页。
- 原框架的 `confidence` 与 Nodara 的 ZNCC `threshold` 是不同指标。转换值（0.88 与 0.7）是最接近的
  直接映射，实际游戏版本可能需要微调。
- 转换捕获整个主显示器，再让 `vision.TemplateMatch` 裁剪原 ROI。这样 `center_x` / `center_y` 仍是
  屏幕坐标；如果只捕获区域，需要把捕获原点加回去。
- `globals.debug` 与 `logConfig` 没有工作流级等价物；请配置 runtime 日志。
- SkyFire 未使用 `limits.maxFailure` / `maxSuccess`。未来若脚本依赖这两个计数，需要在循环体里显式维护计数器。
- `simulate` 只列出顶层节点。嵌套的捕获、视觉与输入节点在运行时逐节点授权并审计。
- `core.Subworkflow` 最多嵌套 8 层；SkyFire 只用到 2 层。
- 除非 runtime 以 `--allow-all` 启动，否则工作流需要 `screen.capture`、`vision.analyze` 与
  `input.control` 审批。

## 7. 校验与运行

```powershell
cd Nodara-Core
cargo run -p nodara-cli -- validate --in-process ..\examples\skyfire.json
cargo run -p nodara-cli -- simulate --in-process ..\examples\skyfire.json
cargo run -p nodara-cli -- run --in-process --allow-all ..\examples\skyfire.json
```

最后一条命令会执行真实截屏、模板匹配与键鼠输入。运行前请把游戏窗口置于前台并确认坐标。
