//! Deterministic, pausable workflow execution.
//!
//! The engine walks the graph in topological order, activating nodes branch by
//! branch as guards evaluate true. It owns no I/O: every side effect happens
//! inside a [`NodeExecutor`], and every observation leaves through the event bus
//! and audit log. That is what lets the same engine drive the CLI, the Studio and
//! an autonomous agent without special cases.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use nodara_schema::{
    validate_with, EdgeBranch, ExecutionEvent, RetryBackoff, RunStatus, ValidationOptions,
    Workflow, WorkflowGraph,
};

use crate::audit::{AuditCategory, AuditLog, AuditRecord, NullAuditLog};
use crate::context::{ArtifactStore, ExecutionContext};
use crate::control::RunControl;
use crate::error::{ExecutionError, NodeError, NodeResult};
use crate::events::{EventBus, EventSink, NullEventSink};
use crate::executor::NodeInput;
use crate::expr::evaluate_expression;
use crate::policy::{ApprovalHandler, AutoApprove, CapabilityPolicy, DefaultPolicy};
use crate::registry::CapabilityRegistry;
use crate::subworkflow::{SubworkflowResult, SubworkflowRunner};

/// Tunables for a run.
#[derive(Debug, Clone)]
pub struct EngineOptions {
    /// Validate the workflow (including capability checks) before running.
    pub validate: bool,
    /// Validation strictness.
    pub validation: ValidationOptions,
    /// Hard ceiling on executed nodes, as a runaway-loop guard.
    pub max_nodes: usize,
}

impl Default for EngineOptions {
    fn default() -> Self {
        Self {
            validate: true,
            validation: ValidationOptions::default(),
            max_nodes: 10_000,
        }
    }
}

/// A request to execute a workflow.
pub struct RunRequest {
    /// Workflow to execute.
    pub workflow: Workflow,
    /// Caller-supplied run id. A UUID is generated when omitted.
    pub run_id: Option<String>,
    /// Variables that override or extend the workflow's own defaults.
    pub variables: BTreeMap<String, serde_json::Value>,
    /// Start with execution paused before the first node.
    pub start_paused: bool,
    /// Destination for execution events.
    pub event_sink: Arc<dyn EventSink>,
    /// Optional shared artefact store. Runtimes supply one so API clients can
    /// inspect images and other intermediate payloads after execution.
    pub artifacts: Option<Arc<ArtifactStore>>,
    /// Optional per-run approval strategy. Falls back to the engine default.
    pub approval: Option<Arc<dyn ApprovalHandler>>,
}

impl std::fmt::Debug for RunRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RunRequest")
            .field("workflow_id", &self.workflow.id)
            .field("run_id", &self.run_id)
            .field("variables", &self.variables.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl RunRequest {
    /// A request with no extra variables and a discarding event sink.
    pub fn new(workflow: Workflow) -> Self {
        Self {
            workflow,
            run_id: None,
            variables: BTreeMap::new(),
            start_paused: false,
            event_sink: Arc::new(NullEventSink),
            artifacts: None,
            approval: None,
        }
    }

    /// Builder-style event sink.
    #[must_use]
    pub fn with_event_sink(mut self, sink: Arc<dyn EventSink>) -> Self {
        self.event_sink = sink;
        self
    }

    /// Builder-style run id.
    #[must_use]
    pub fn with_run_id(mut self, run_id: impl Into<String>) -> Self {
        self.run_id = Some(run_id.into());
        self
    }

    /// Builder-style variable overrides.
    #[must_use]
    pub fn with_variables(mut self, variables: BTreeMap<String, serde_json::Value>) -> Self {
        self.variables = variables;
        self
    }

    /// Start with a pause before the first node so callers can step manually.
    #[must_use]
    pub fn with_start_paused(mut self, start_paused: bool) -> Self {
        self.start_paused = start_paused;
        self
    }

    /// Share an artifact store with the caller so outputs remain inspectable.
    #[must_use]
    pub fn with_artifacts(mut self, artifacts: Arc<ArtifactStore>) -> Self {
        self.artifacts = Some(artifacts);
        self
    }

    /// Override the approval strategy for this run only.
    #[must_use]
    pub fn with_approval(mut self, approval: Arc<dyn ApprovalHandler>) -> Self {
        self.approval = Some(approval);
        self
    }
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RunFailure {
    /// Stable machine-readable code.
    pub code: String,
    /// Human-readable message.
    pub message: String,
}

/// The result of a completed run.
#[derive(Debug, Clone)]
pub struct RunOutcome {
    /// Run identifier.
    pub run_id: String,
    /// Terminal status.
    pub status: RunStatus,
    /// Number of nodes actually executed.
    pub nodes_executed: usize,
    /// Final variable scope.
    pub variables: BTreeMap<String, serde_json::Value>,
    /// Wall-clock duration in milliseconds.
    pub duration_ms: u64,
    /// Failure details, when the run did not complete.
    pub failure: Option<RunFailure>,
}

impl RunOutcome {
    /// True when the run completed successfully.
    pub fn is_success(&self) -> bool {
        self.status == RunStatus::Completed
    }
}

/// A handle to a run started on its own thread.
pub struct RunningRun {
    run_id: String,
    control: RunControl,
    join: Option<std::thread::JoinHandle<RunOutcome>>,
    /// Set when the thread could not be created at all; `join` reports it as
    /// a failed run instead of the process aborting at spawn time.
    spawn_error: Option<String>,
}

impl std::fmt::Debug for RunningRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RunningRun")
            .field("run_id", &self.run_id)
            .finish()
    }
}

impl RunningRun {
    /// Run identifier.
    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    /// Control handle for pause / resume / step / cancel.
    pub fn control(&self) -> &RunControl {
        &self.control
    }

    /// Block until the run finishes and return its outcome.
    pub fn join(mut self) -> RunOutcome {
        if let Some(error) = self.spawn_error.take() {
            return RunOutcome {
                run_id: self.run_id.clone(),
                status: RunStatus::Failed,
                nodes_executed: 0,
                variables: BTreeMap::new(),
                duration_ms: 0,
                failure: Some(RunFailure {
                    code: "E_THREAD".to_string(),
                    message: format!("could not spawn the run thread: {error}"),
                }),
            };
        }
        match self.join.take() {
            Some(handle) => handle.join().unwrap_or_else(|_| RunOutcome {
                run_id: self.run_id.clone(),
                status: RunStatus::Failed,
                nodes_executed: 0,
                variables: BTreeMap::new(),
                duration_ms: 0,
                failure: Some(RunFailure {
                    code: "E_PANIC".to_string(),
                    message: "run thread panicked".to_string(),
                }),
            }),
            None => RunOutcome {
                run_id: self.run_id.clone(),
                status: RunStatus::Failed,
                nodes_executed: 0,
                variables: BTreeMap::new(),
                duration_ms: 0,
                failure: Some(RunFailure {
                    code: "E_JOINED".to_string(),
                    message: "run was already joined".to_string(),
                }),
            },
        }
    }
}

/// Executes workflows against a fixed capability registry, policy and audit log.
#[derive(Clone)]
pub struct WorkflowEngine {
    registry: Arc<CapabilityRegistry>,
    policy: Arc<dyn CapabilityPolicy>,
    approval: Arc<dyn ApprovalHandler>,
    audit: Arc<dyn AuditLog>,
    options: EngineOptions,
}

impl std::fmt::Debug for WorkflowEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkflowEngine")
            .field("registry", &self.registry)
            .field("options", &self.options)
            .finish()
    }
}

impl WorkflowEngine {
    /// Create an engine with the default policy, auto-approval and no audit sink.
    pub fn new(registry: Arc<CapabilityRegistry>) -> Self {
        Self {
            registry,
            policy: Arc::new(DefaultPolicy),
            approval: Arc::new(AutoApprove),
            audit: Arc::new(NullAuditLog),
            options: EngineOptions::default(),
        }
    }

    /// Replace the capability policy.
    #[must_use]
    pub fn with_policy(mut self, policy: Arc<dyn CapabilityPolicy>) -> Self {
        self.policy = policy;
        self
    }

    /// Replace the approval handler.
    #[must_use]
    pub fn with_approval(mut self, approval: Arc<dyn ApprovalHandler>) -> Self {
        self.approval = approval;
        self
    }

    /// Replace the audit log.
    #[must_use]
    pub fn with_audit(mut self, audit: Arc<dyn AuditLog>) -> Self {
        self.audit = audit;
        self
    }

    /// Replace engine options.
    #[must_use]
    pub fn with_options(mut self, options: EngineOptions) -> Self {
        self.options = options;
        self
    }

    /// The capability registry in use.
    pub fn registry(&self) -> &CapabilityRegistry {
        &self.registry
    }

    /// The options in use.
    pub fn options(&self) -> &EngineOptions {
        &self.options
    }

    /// Start a run on a dedicated thread.
    pub fn spawn(&self, mut request: RunRequest) -> RunningRun {
        let run_id = request
            .run_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        request.run_id = Some(run_id.clone());
        let control = RunControl::new();
        let engine = self.clone();
        let thread_control = control.clone();
        let thread_run_id = run_id.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("nodara-run-{thread_run_id}"))
            .spawn(move || engine.run(request, &thread_control));
        RunningRun {
            run_id,
            control,
            spawn_error: spawned.as_ref().err().map(|error| error.to_string()),
            join: spawned.ok(),
        }
    }

    /// Execute a workflow synchronously on the calling thread.
    pub fn run(&self, request: RunRequest, control: &RunControl) -> RunOutcome {
        let run_id = request
            .run_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let bus = EventBus::new(run_id.clone(), request.event_sink.clone());
        let artifacts = request
            .artifacts
            .unwrap_or_else(|| Arc::new(ArtifactStore::new()));
        let approval = request.approval.unwrap_or_else(|| self.approval.clone());
        let scope = RunScope {
            run_id,
            bus,
            artifacts,
            control: control.clone(),
            approval,
            budget: Arc::new(AtomicUsize::new(self.options.max_nodes)),
            executed: Arc::new(AtomicUsize::new(0)),
            inherited_secrets: Arc::new(HashSet::new()),
            validate: self.options.validate,
            lifecycle: true,
            finish_control: true,
            start_paused: request.start_paused,
        };
        self.execute(request.workflow, request.variables, scope, 0, None)
            .outcome
    }

    fn execute(
        &self,
        mut workflow: Workflow,
        overrides: BTreeMap<String, serde_json::Value>,
        scope: RunScope,
        depth: usize,
        prefix: Option<&str>,
    ) -> RunResult {
        let started = Instant::now();
        let run_id = scope.run_id.clone();
        let seeded = seeded_variables(&workflow, &overrides);
        let executed_before = scope.executed.load(Ordering::SeqCst);
        let control = scope.control.clone();
        let bus = scope.bus.clone();

        // --- static validation ----------------------------------------------
        if scope.validate {
            let report = validate_with(&workflow, self.registry.as_ref(), &self.options.validation);
            if !report.is_valid() {
                let message = format!(
                    "workflow `{}` failed validation with {} error(s)",
                    workflow.id,
                    report.error_count()
                );
                if scope.lifecycle {
                    self.audit.record(
                        AuditRecord::new(
                            run_id.clone(),
                            AuditCategory::RunFinished,
                            message.clone(),
                        )
                        .detail(serde_json::to_value(&report).unwrap_or_default()),
                    );
                }
                return failed_result(
                    &scope,
                    started,
                    seeded,
                    "E_VALIDATION",
                    message,
                    executed_before,
                );
            }
        }

        if let Some(prefix) = prefix {
            workflow = prefix_workflow(workflow, prefix);
        }

        // --- scheduling plan -------------------------------------------------
        let graph = WorkflowGraph::new(&workflow);
        let mut secrets: HashSet<String> = (*scope.inherited_secrets).clone();
        secrets.extend(
            workflow
                .variables
                .iter()
                .filter(|(_, variable)| variable.secret)
                .map(|(name, _)| name.clone()),
        );

        let Some(entry) = graph.entry_node() else {
            return failed_result(
                &scope,
                started,
                seeded,
                "E_NO_ENTRY_POINT",
                "workflow has no entry point".to_string(),
                executed_before,
            );
        };
        let entry_id = entry.id.clone();

        let order: Vec<String> = match graph.topological_order() {
            Ok(order) => order.into_iter().map(str::to_string).collect(),
            Err(error) => {
                return failed_result(
                    &scope,
                    started,
                    seeded,
                    "E_GRAPH",
                    error.to_string(),
                    executed_before,
                );
            }
        };

        let mut context = ExecutionContext::new(
            run_id.clone(),
            workflow.id.clone(),
            seeded.clone(),
            secrets.clone(),
            scope.control.clone(),
            scope.bus.clone(),
            self.policy.clone(),
            scope.approval.clone(),
            self.audit.clone(),
            scope.artifacts.clone(),
        );
        context.set_subworkflow_runner(Arc::new(NestedRunner {
            engine: self.clone(),
            scope: scope.clone(),
            depth,
            secrets: Arc::new(secrets),
        }));

        if scope.lifecycle {
            bus.emit(ExecutionEvent::RunStarted {
                workflow_id: workflow.id.clone(),
            });
            if scope.start_paused {
                bus.emit(ExecutionEvent::RunPaused);
            }
            self.audit.record(AuditRecord::new(
                run_id.clone(),
                AuditCategory::RunStarted,
                format!("run started for workflow `{}`", workflow.id),
            ));
        }

        // --- execution -------------------------------------------------------
        let mut activated: HashSet<String> = HashSet::from([entry_id]);
        let mut node_outputs: HashMap<String, BTreeMap<String, serde_json::Value>> = HashMap::new();
        let mut status = RunStatus::Completed;
        let mut failure: Option<RunFailure> = None;

        for node_id in order {
            if control.is_cancelled() {
                status = RunStatus::Cancelled;
                failure = Some(cancelled_failure());
                break;
            }
            if !activated.contains(&node_id) {
                continue;
            }
            if !take_budget(&scope.budget) {
                status = RunStatus::Failed;
                failure = Some(RunFailure {
                    code: "E_NODE_LIMIT".to_string(),
                    message: format!("execution exceeded {} nodes", self.options.max_nodes),
                });
                break;
            }
            if let Err(NodeError::Cancelled) = control.await_permission() {
                status = RunStatus::Cancelled;
                failure = Some(cancelled_failure());
                break;
            }

            let Some(node) = graph.node(&node_id).cloned() else {
                continue;
            };
            context.set_node(Some(node.id.clone()));

            if !node.enabled {
                context.log(
                    nodara_schema::LogLevel::Info,
                    format!("node `{}` is disabled and was skipped", node.id),
                );
                for edge in graph.edges_from(&node.id) {
                    if edge_is_taken(edge, &context, &bus, NodeOutcome::Success) {
                        activated.insert(edge.target.clone());
                        bus.emit(ExecutionEvent::EdgeActivated {
                            edge_id: edge.id.clone(),
                            source: edge.source.clone(),
                            target: edge.target.clone(),
                            branch: edge.branch,
                        });
                    }
                }
                continue;
            }

            if let Some(condition) = &node.condition {
                match evaluate_expression(condition, context.variables()) {
                    Ok(value) if value == 0.0 || value.is_nan() => {
                        context.log(
                            nodara_schema::LogLevel::Info,
                            format!("node `{}` skipped because condition is false", node.id),
                        );
                        continue;
                    }
                    Ok(_) => {}
                    Err(error) => {
                        let error = NodeError::InvalidConfig(format!(
                            "invalid node condition `{condition}`: {error}"
                        ));
                        bus.emit(ExecutionEvent::NodeFailed {
                            node_id: node.id.clone(),
                            code: error.code().to_string(),
                            message: error.to_string(),
                            retryable: false,
                            variables_after: context.redacted_variables(),
                        });
                        self.audit.record(
                            AuditRecord::new(
                                run_id.clone(),
                                AuditCategory::NodeFailed,
                                error.to_string(),
                            )
                            .node(node.id.clone(), node.node_type.clone()),
                        );
                        status = RunStatus::Failed;
                        failure = Some(RunFailure {
                            code: error.code().to_string(),
                            message: error.to_string(),
                        });
                        break;
                    }
                }
            }

            if node.breakpoint && !control.is_paused() {
                context.log(
                    nodara_schema::LogLevel::Info,
                    format!("breakpoint hit before node `{}`", node.id),
                );
                control.pause();
                bus.emit(ExecutionEvent::RunPaused);
                if let Err(NodeError::Cancelled) = control.await_permission() {
                    status = RunStatus::Cancelled;
                    failure = Some(cancelled_failure());
                    break;
                }
            }

            let Some(executor) = self.registry.get(&node.node_type) else {
                let error = ExecutionError::UnknownNodeType {
                    node_id: node.id.clone(),
                    node_type: node.node_type.clone(),
                };
                status = RunStatus::Failed;
                failure = Some(RunFailure {
                    code: error.code().to_string(),
                    message: error.to_string(),
                });
                break;
            };
            let descriptor = executor.descriptor();

            // Policies see the resolved configuration, matching the
            // `CapabilityRequest::input` contract: context-sensitive rules
            // must observe the values the node will actually run with.
            let resolved_config = context.resolve_config(&node.config, &descriptor.config_schema);
            if let Err(error) = context.authorize(
                &node.node_type,
                &descriptor.permissions,
                descriptor.dangerous,
                &resolved_config,
            ) {
                let message = error.to_string();
                bus.emit(ExecutionEvent::NodeFailed {
                    node_id: node.id.clone(),
                    code: error.code().to_string(),
                    message: message.clone(),
                    retryable: error.retryable(),
                    variables_after: context.redacted_variables(),
                });
                self.audit.record(
                    AuditRecord::new(run_id.clone(), AuditCategory::NodeFailed, message.clone())
                        .node(node.id.clone(), node.node_type.clone()),
                );
                status = if matches!(error, NodeError::Cancelled) {
                    RunStatus::Cancelled
                } else {
                    RunStatus::Failed
                };
                failure = Some(RunFailure {
                    code: error.code().to_string(),
                    message,
                });
                break;
            }

            let mut inputs = BTreeMap::new();
            for edge in graph.data_edges_to(&node.id) {
                let (Some(source_port), Some(target_port)) =
                    (edge.source_port.as_deref(), edge.target_port.as_deref())
                else {
                    continue;
                };
                let value = node_outputs
                    .get(&edge.source)
                    .and_then(|outputs| outputs.get(source_port))
                    .cloned()
                    .unwrap_or(serde_json::Value::Null);
                inputs.insert(target_port.to_string(), value.clone());
                bus.emit(ExecutionEvent::DataTransferred {
                    edge_id: edge.id.clone(),
                    source: edge.source.clone(),
                    target: edge.target.clone(),
                    source_port: source_port.to_string(),
                    target_port: target_port.to_string(),
                    value,
                });
            }

            let input = NodeInput {
                node_id: node.id.clone(),
                node_type: node.node_type.clone(),
                config: node.config.clone(),
                resolved_config,
                inputs,
                timeout_ms: node.timeout_ms,
            };

            bus.emit(ExecutionEvent::NodeStarted {
                node_id: node.id.clone(),
                node_type: node.node_type.clone(),
                input: Some(nodara_schema::NodeInputSnapshot {
                    config: input.config.clone(),
                    resolved_config: input.resolved_config.clone(),
                    inputs: input.inputs.clone(),
                    variables_before: context.redacted_variables(),
                    timeout_ms: input.timeout_ms,
                }),
            });
            self.audit.record(
                AuditRecord::new(
                    run_id.clone(),
                    AuditCategory::NodeStarted,
                    format!("node `{}` started", node.id),
                )
                .node(node.id.clone(), node.node_type.clone()),
            );

            let node_started = Instant::now();
            if !wait_interruptible(&control, node.delay_before_ms) {
                status = RunStatus::Cancelled;
                failure = Some(cancelled_failure());
                break;
            }

            let mut attempt = 0u32;
            let execution = loop {
                attempt = attempt.saturating_add(1);
                match executor.execute(input.clone(), &mut context) {
                    Ok(output) => break Some(Ok(output)),
                    Err(error)
                        if attempt <= node.retry && !matches!(&error, NodeError::Cancelled) =>
                    {
                        context.log(
                            nodara_schema::LogLevel::Warn,
                            format!(
                                "node `{}` attempt {attempt} failed: {error}; retrying",
                                node.id
                            ),
                        );
                        if !wait_interruptible(&control, retry_delay_ms(&node, attempt)) {
                            break None;
                        }
                    }
                    Err(error) => break Some(Err(error)),
                }
            };

            let Some(execution) = execution else {
                status = RunStatus::Cancelled;
                failure = Some(cancelled_failure());
                break;
            };

            match execution {
                Ok(output) => {
                    scope.executed.fetch_add(1, Ordering::SeqCst);
                    let duration_ms = node_started.elapsed().as_millis() as u64;
                    for (name, value) in &output.variables {
                        context.set_variable(name.clone(), value.clone());
                    }
                    if let Some(name) = node.result_var.as_deref().filter(|name| !name.is_empty()) {
                        let captured = match node.result_port.as_deref() {
                            Some(port) => output.outputs.get(port).cloned().unwrap_or_default(),
                            None => output
                                .outputs
                                .get("out")
                                .cloned()
                                .or_else(|| output.outputs.values().next().cloned())
                                .unwrap_or_default(),
                        };
                        context.set_variable(name.to_string(), captured);
                    }
                    node_outputs.insert(node.id.clone(), output.outputs.clone());

                    bus.emit(ExecutionEvent::NodeFinished {
                        node_id: node.id.clone(),
                        outputs: output.outputs.clone(),
                        variables_after: context.redacted_variables(),
                        duration_ms,
                    });
                    self.audit.record(
                        AuditRecord::new(
                            run_id.clone(),
                            AuditCategory::NodeFinished,
                            format!("node `{}` finished in {duration_ms}ms", node.id),
                        )
                        .node(node.id.clone(), node.node_type.clone()),
                    );

                    if !wait_interruptible(&control, node.delay_after_ms) {
                        status = RunStatus::Cancelled;
                        failure = Some(cancelled_failure());
                        break;
                    }
                    for edge in graph.edges_from(&node.id) {
                        if edge_is_taken(edge, &context, &bus, NodeOutcome::Success) {
                            activated.insert(edge.target.clone());
                            bus.emit(ExecutionEvent::EdgeActivated {
                                edge_id: edge.id.clone(),
                                source: edge.source.clone(),
                                target: edge.target.clone(),
                                branch: edge.branch,
                            });
                        }
                    }
                    if node.node_type == "core.End" {
                        break;
                    }
                }
                Err(error) => {
                    let duration_ms = node_started.elapsed().as_millis() as u64;
                    context.set_variable(
                        "last_error",
                        serde_json::json!({
                            "code": error.code(),
                            "message": error.to_string(),
                            "node_id": node.id,
                            "retryable": error.retryable(),
                        }),
                    );
                    bus.emit(ExecutionEvent::NodeFailed {
                        node_id: node.id.clone(),
                        code: error.code().to_string(),
                        message: error.to_string(),
                        retryable: error.retryable(),
                        variables_after: context.redacted_variables(),
                    });
                    self.audit.record(
                        AuditRecord::new(
                            run_id.clone(),
                            AuditCategory::NodeFailed,
                            format!("node `{}` failed: {error}", node.id),
                        )
                        .node(node.id.clone(), node.node_type.clone())
                        .detail(serde_json::json!({ "duration_ms": duration_ms })),
                    );
                    let has_failure_route = graph
                        .edges_from(&node.id)
                        .iter()
                        .any(|edge| edge.branch == EdgeBranch::Failure);
                    if !matches!(error, NodeError::Cancelled)
                        && (has_failure_route || node.continue_on_error)
                    {
                        let mut routed_failure = false;
                        for edge in graph.edges_from(&node.id) {
                            if edge_is_taken(edge, &context, &bus, NodeOutcome::Failure) {
                                routed_failure = true;
                                activated.insert(edge.target.clone());
                                bus.emit(ExecutionEvent::EdgeActivated {
                                    edge_id: edge.id.clone(),
                                    source: edge.source.clone(),
                                    target: edge.target.clone(),
                                    branch: edge.branch,
                                });
                            }
                        }
                        if routed_failure || node.continue_on_error {
                            let reason = if routed_failure {
                                "a failure branch handles it"
                            } else {
                                "`continue_on_error` is enabled"
                            };
                            context.log(
                                nodara_schema::LogLevel::Warn,
                                format!("node `{}` failed; continuing because {reason}", node.id),
                            );
                            continue;
                        }
                    }
                    status = if matches!(error, NodeError::Cancelled) {
                        RunStatus::Cancelled
                    } else {
                        RunStatus::Failed
                    };
                    failure = Some(RunFailure {
                        code: error.code().to_string(),
                        message: error.to_string(),
                    });
                    break;
                }
            }
        }

        context.set_node(None);
        // The outcome feeds run snapshots and CLI reports, so it carries the
        // redacted scope; raw secret values never leave the execution context.
        let raw_variables = context.variables().clone();
        let variables = context.redacted_variables();
        let duration_ms = started.elapsed().as_millis() as u64;
        let total_executed = scope.executed.load(Ordering::SeqCst);
        let nodes_executed = total_executed.saturating_sub(executed_before);

        if scope.lifecycle {
            match status {
                RunStatus::Completed => {
                    bus.emit(ExecutionEvent::RunCompleted {
                        nodes_executed: total_executed,
                        duration_ms,
                    });
                }
                RunStatus::Cancelled => {
                    bus.emit(ExecutionEvent::RunCancelled {
                        reason: failure.as_ref().map(|f| f.message.clone()),
                    });
                }
                _ => {
                    let reported = failure.clone().unwrap_or(RunFailure {
                        code: "E_UNKNOWN".to_string(),
                        message: "unknown failure".to_string(),
                    });
                    bus.emit(ExecutionEvent::RunFailed {
                        code: reported.code,
                        message: reported.message,
                    });
                }
            }
            self.audit.record(
                AuditRecord::new(
                    run_id.clone(),
                    AuditCategory::RunFinished,
                    format!("run finished with status {status:?}"),
                )
                .detail(serde_json::json!({
                    "nodes_executed": total_executed,
                    "duration_ms": duration_ms,
                    "failure": failure,
                })),
            );
        }
        if scope.finish_control {
            control.finish();
        }

        RunResult {
            outcome: RunOutcome {
                run_id,
                status,
                nodes_executed: total_executed,
                variables,
                duration_ms,
                failure,
            },
            raw_variables,
            nodes_executed,
        }
    }
}

/// State shared by a top-level run and every nested workflow it starts.
#[derive(Clone)]
struct RunScope {
    run_id: String,
    bus: Arc<EventBus>,
    artifacts: Arc<ArtifactStore>,
    control: RunControl,
    approval: Arc<dyn ApprovalHandler>,
    budget: Arc<AtomicUsize>,
    executed: Arc<AtomicUsize>,
    inherited_secrets: Arc<HashSet<String>>,
    validate: bool,
    lifecycle: bool,
    finish_control: bool,
    start_paused: bool,
}

/// One execution result, with both the public outcome and the raw scope.
struct RunResult {
    outcome: RunOutcome,
    raw_variables: BTreeMap<String, serde_json::Value>,
    nodes_executed: usize,
}

/// Runs nested workflows with the parent run's control, events and budget.
struct NestedRunner {
    engine: WorkflowEngine,
    scope: RunScope,
    depth: usize,
    secrets: Arc<HashSet<String>>,
}

impl SubworkflowRunner for NestedRunner {
    fn run_subworkflow(
        &self,
        workflow: Workflow,
        variables: BTreeMap<String, serde_json::Value>,
        prefix: String,
    ) -> NodeResult<SubworkflowResult> {
        if self.depth >= nodara_schema::MAX_SUBWORKFLOW_DEPTH {
            return Err(NodeError::InvalidConfig(format!(
                "subworkflow nesting exceeds {} levels",
                nodara_schema::MAX_SUBWORKFLOW_DEPTH
            )));
        }

        let mut child = self.scope.clone();
        child.lifecycle = false;
        child.finish_control = false;
        child.validate = false;
        child.start_paused = false;
        child.inherited_secrets = self.secrets.clone();

        let result = self.engine.execute(
            workflow,
            variables,
            child,
            self.depth + 1,
            Some(prefix.as_str()),
        );

        if result.outcome.status == RunStatus::Cancelled {
            return Err(NodeError::Cancelled);
        }

        Ok(SubworkflowResult {
            status: result.outcome.status,
            variables: result.raw_variables,
            nodes_executed: result.nodes_executed,
            duration_ms: result.outcome.duration_ms,
            failure: result.outcome.failure,
        })
    }
}

/// Prefix every nested node and edge id so events and audit records stay unique.
fn prefix_workflow(mut workflow: Workflow, prefix: &str) -> Workflow {
    for node in &mut workflow.nodes {
        node.id = format!("{prefix}/{}", node.id);
    }
    for edge in &mut workflow.edges {
        edge.id = format!("{prefix}/{}", edge.id);
        edge.source = format!("{prefix}/{}", edge.source);
        edge.target = format!("{prefix}/{}", edge.target);
    }
    workflow
}

/// Reserve one node from the shared run budget.
fn take_budget(budget: &AtomicUsize) -> bool {
    let mut current = budget.load(Ordering::SeqCst);
    loop {
        if current == 0 {
            return false;
        }
        match budget.compare_exchange(current, current - 1, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return true,
            Err(next) => current = next,
        }
    }
}

/// Build the outcome for a run that failed before its execution loop started.
fn failed_result(
    scope: &RunScope,
    started: Instant,
    raw_variables: BTreeMap<String, serde_json::Value>,
    code: &str,
    message: String,
    executed_before: usize,
) -> RunResult {
    let duration_ms = started.elapsed().as_millis() as u64;
    if scope.lifecycle {
        scope.bus.emit(ExecutionEvent::RunFailed {
            code: code.to_string(),
            message: message.clone(),
        });
    }
    if scope.finish_control {
        scope.control.finish();
    }
    let total_executed = scope.executed.load(Ordering::SeqCst);
    RunResult {
        outcome: RunOutcome {
            run_id: scope.run_id.clone(),
            status: RunStatus::Failed,
            nodes_executed: total_executed,
            variables: raw_variables.clone(),
            duration_ms,
            failure: Some(RunFailure {
                code: code.to_string(),
                message,
            }),
        },
        raw_variables,
        nodes_executed: total_executed.saturating_sub(executed_before),
    }
}

/// Sleep in short slices so run cancellation and pause boundaries stay responsive.
fn wait_interruptible(control: &RunControl, total_ms: u64) -> bool {
    let mut remaining = total_ms;
    while remaining > 0 {
        if control.is_cancelled() {
            return false;
        }
        let slice = remaining.min(25);
        std::thread::sleep(Duration::from_millis(slice));
        remaining -= slice;
    }
    !control.is_cancelled()
}

fn cancelled_failure() -> RunFailure {
    RunFailure {
        code: "E_CANCELLED".to_string(),
        message: "run cancelled".to_string(),
    }
}

fn seeded_variables(
    workflow: &Workflow,
    overrides: &BTreeMap<String, serde_json::Value>,
) -> BTreeMap<String, serde_json::Value> {
    let mut variables: BTreeMap<String, serde_json::Value> = workflow
        .variables
        .iter()
        .map(|(name, variable)| (name.clone(), variable.value.clone()))
        .collect();
    for (name, value) in overrides {
        variables.insert(name.clone(), value.clone());
    }
    variables
}

fn retry_delay_ms(node: &nodara_schema::Node, failed_attempt: u32) -> u64 {
    let delay = match node.retry_backoff {
        RetryBackoff::Fixed => node.retry_delay_ms,
        RetryBackoff::Exponential => {
            let shift = failed_attempt.saturating_sub(1).min(63);
            node.retry_delay_ms.saturating_mul(1u64 << shift)
        }
    };
    node.retry_max_delay_ms
        .map_or(delay, |maximum| delay.min(maximum))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeOutcome {
    Success,
    Failure,
}

fn edge_is_taken(
    edge: &nodara_schema::Edge,
    context: &ExecutionContext,
    bus: &EventBus,
    outcome: NodeOutcome,
) -> bool {
    let branch_matches = match edge.branch {
        EdgeBranch::Always => true,
        EdgeBranch::Success => outcome == NodeOutcome::Success,
        EdgeBranch::Failure => outcome == NodeOutcome::Failure,
    };
    if !branch_matches {
        return false;
    }

    let Some(condition) = &edge.condition else {
        return true;
    };
    match evaluate_expression(condition, context.variables()) {
        Ok(value) => value != 0.0 && !value.is_nan(),
        Err(error) => {
            bus.emit(ExecutionEvent::Log {
                level: nodara_schema::LogLevel::Warn,
                message: format!(
                    "edge `{}` guard `{condition}` could not be evaluated: {error}; treating as false",
                    edge.id
                ),
                node_id: None,
            });
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_and_exponential_retry_delays_are_capped() {
        let mut node = nodara_schema::Node::new("n", "test.Node");
        node.retry_delay_ms = 100;
        node.retry_max_delay_ms = Some(250);
        assert_eq!(retry_delay_ms(&node, 1), 100);
        assert_eq!(retry_delay_ms(&node, 2), 100);

        node.retry_backoff = RetryBackoff::Exponential;
        assert_eq!(retry_delay_ms(&node, 1), 100);
        assert_eq!(retry_delay_ms(&node, 2), 200);
        assert_eq!(retry_delay_ms(&node, 3), 250);
    }
}
