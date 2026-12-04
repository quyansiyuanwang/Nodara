# Architecture

## Dependency direction

```text
              nodara-schema          contracts only; no I/O beyond reading a file
                  |
              nodara-core            engine, executor SDK, policy, audit
                  |
              nodara-plugin          JSON-RPC, transports, plugin host
                  |
              nodara-runtime         HTTP + WebSocket API, run manager
                  |
              nodara-cli             command line host

  nodara-platform  \  capabilities implemented with nodara-core, served as plugins
  nodara-vision    /  by nodara-plugin
```

Arrows point from a consumer to what it consumes. The important properties:

* `nodara-core` **never** depends on `nodara-runtime`, `nodara-plugin`, `nodara-cli` or any
  capability crate;
* `nodara-runtime` never depends on `nodara-platform` or `nodara-vision`. The official
  capabilities reach it the same way a third-party plugin does — through
  `nodara-plugin` — and the CLI decides whether to launch them as processes or
  register them in-process;
* the Studio and the agent are not crates in this repository at all. They are
  HTTP clients.

## Crates

| Crate | Responsibility | Depends on |
|-------|----------------|------------|
| `nodara-schema` | Workflow, manifest, descriptor and event types; validation; graph algorithms; migration; JSON Schema generation | serde, schemars |
| `nodara-core` | `NodeExecutor` SDK, `CapabilityRegistry`, `ExtensionRegistry`, `WorkflowEngine`, run control, policy, audit, events, built-in nodes | `nodara-schema` |
| `nodara-plugin` | JSON-RPC 2.0, stdio and in-process transports, plugin client, plugin server, discovery, host | `nodara-schema`, `nodara-core` |
| `nodara-runtime` | Runtime composition, run manager, HTTP/WebSocket API | `nodara-schema`, `nodara-core`, `nodara-plugin` |
| `nodara-platform` | Windows input, windows, capture, clipboard, child processes | `nodara-core`, `nodara-schema`, `nodara-plugin` (for its binary) |
| `nodara-vision` | Template matching, pluggable OCR | `nodara-core`, `nodara-schema`, `nodara-plugin` (for its binary) |
| `nodara-cli` | `validate`, `run`, `simulate`, `inspect`, `migrate`, `plugins`, `schema`, `serve` | everything |
| `nodara-testkit` | Workflow builder, recording/failing executors, in-process plugin harness, static node index | `nodara-schema`, `nodara-core`, `nodara-plugin` |

## The three public interfaces

The architecture document names three interfaces. They map onto the code
directly:

**1. Rust SDK** — `nodara_core::NodeExecutor`:

```rust
pub trait NodeExecutor: Send + Sync {
    fn descriptor(&self) -> NodeDescriptor;
    fn execute(
        &self,
        input: NodeInput,
        context: &mut ExecutionContext,
    ) -> Result<NodeOutput, NodeError>;
}
```

It is synchronous on purpose. Each run owns a dedicated thread, so a node may
block on a plugin round-trip, a Win32 call or a sleep without stalling an async
runtime. That is also why the engine needs no `async` colouring to coordinate
external processes.

**2. JSON Schema** — generated from the Rust types by `nodara-cli schema`, so the
published documents and the code cannot drift. The workflow schema is *composed*
with the installed node catalog: `nodara_schema::workflow_schema_for` folds each
descriptor's `config_schema` in under an `if`/`then` branch keyed on `type`, and
the runtime serves the result at `GET /api/v1/schema/workflow`. A workflow file
that declares that URL as its `$schema` therefore completes node types,
configuration keys, defaults and enums in any JSON-Schema-aware editor, which is
the experience the original single-process implementation got from generating
one schema from every node model.

**3. Runtime protocol** — JSON-RPC over stdio between runtime and plugin, and
HTTP/WebSocket between clients and runtime.

## Execution model

```text
RunManager.start
   |
   +--> WorkflowEngine.run  (dedicated OS thread)
          |
          +--> validate (capability-aware)
          +--> topological order + branch activation
          +--> for each activated node:
          |      control.await_permission()   <- pause / step / cancel
          |      policy.decide()              -> event + audit
          |      executor.execute()           -> local or plugin
          |      publish NodeFinished / activate guarded edges
          |
          +--> RunCompleted | RunFailed | RunCancelled
```

Two properties fall out of this shape:

* **Pause is deterministic.** The engine checks in at node boundaries, so a run
  always suspends between nodes, never mid-node. Cancellation is stronger:
  `RunControl` is visible to executors, and the long-running built-ins
  (`system.Delay`) poll it, so cancel is prompt even inside a node.
* **Branch pruning is data-driven.** An outgoing edge with no `condition` is
  always taken; one with a `condition` is taken when the expression evaluates
  truthy. Nodes that are never activated are never executed, which is what makes
  a single graph express both branches without a dedicated branch node.

`core.Subworkflow` keeps the graph itself acyclic while still expressing loops:
the node runs an inline workflow through a nested `WorkflowEngine::execute` on
the same thread. The nested run shares the parent's `RunControl`, event bus,
artefact store, policy, approvals, audit log and node budget; nested node and
edge ids are prefixed with `<node-id>#<iteration>/`. The inline body is seeded
with the parent scope (parent values win over body defaults), and its raw
variables merge back after each iteration. A depth limit and the shared node
budget bound recursive or runaway nesting; a nested failure fails the node so a
`failure` edge can recover it.

## Policy and audit

Permission is enforced in the runtime, never in a prompt:

```text
engine --> ExecutionContext.authorize(node_type, permissions, dangerous, config)
                |
                +--> CapabilityPolicy.decide() -> Allow | Deny | RequireApproval
                |         RequireApproval --> ApprovalHandler.approve()
                |
                +--> event: capability_decision
                +--> audit: capability evaluated / approval granted or refused
```

The default policy allows safe nodes and requires approval for nodes that declare
permissions or are marked `dangerous` — exactly the list in the architecture
document: input control, file deletion, shell execution, network access,
credential access, browser login, system settings.

Because the decision is a data structure and every decision is audited, an agent
cannot widen its own authority by describing its intentions.

## Why the plugin boundary is real

`PluginsExecutor` (in `nodara-plugin`) implements the *same* `NodeExecutor` trait as
the in-process built-ins, but forwards to a `PluginClient`. The engine cannot tell
the difference, and the test suite proves both paths:

* `crates/nodara-plugin/tests/in_process_plugin.rs` drives a real `PluginServer`
  through `InProcessTransport` and executes it with the real engine;
* `crates/nodara-platform/tests/plugin_process.rs` launches the real
  `nodara-platform-plugin` binary, performs the handshake, describes its node types
  and shuts it down.

That is also why `nodara-platform` and `nodara-vision` build *two* artefacts from one
source: a library an embedded host can register directly, and a binary the
runtime can launch.

## Events

One event stream serves four consumers:

| Consumer | How it reads events |
|----------|---------------------|
| CLI | prints them live during `run` |
| Studio | `WS /api/v1/runs/{id}/events` |
| Agent | same WebSocket, or the run snapshot |
| Audit | the engine writes audit records alongside events |

Events are sequenced by the runtime before fan-out, so a reconnecting client can
detect a gap.
