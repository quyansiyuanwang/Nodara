//! Nested workflow execution through `core.Subworkflow`.

use std::sync::Arc;

use nodara_core::{
    register_builtins, CapabilityRegistry, CollectingEventSink, EngineOptions, ExecutionContext,
    NodeError, NodeExecutor, NodeInput, NodeOutput, NodeResult, RunControl, RunRequest,
    WorkflowEngine,
};
use nodara_schema::{
    Edge, EdgeBranch, ExecutionEvent, Node, NodeDescriptor, RunStatus, Variable, Workflow,
};

fn registry() -> CapabilityRegistry {
    let mut registry = CapabilityRegistry::new();
    register_builtins(&mut registry);
    registry
}

fn engine(registry: CapabilityRegistry) -> WorkflowEngine {
    WorkflowEngine::new(Arc::new(registry))
}

fn variable(value: serde_json::Value) -> Variable {
    Variable {
        value,
        ..Variable::default()
    }
}

fn increment_body() -> Workflow {
    let mut body = Workflow::new("body.increment");
    body.add_node(Node::new("start", "core.Start"));
    body.add_node(
        Node::new("inc", "core.Calculate").with_config(serde_json::json!({
            "expression": "count + 1",
            "output_var": "count"
        })),
    );
    body.add_node(Node::new("end", "core.End"));
    body.add_edge(Edge::new("e1", "start", "inc"));
    body.add_edge(Edge::new("e2", "inc", "end"));
    body.variables
        .insert("count".to_string(), variable(serde_json::json!(0)));
    body
}

fn simple_body(id: &str) -> Workflow {
    let mut body = Workflow::new(id);
    body.add_node(Node::new("start", "core.Start"));
    body.add_node(Node::new("end", "core.End"));
    body.add_edge(Edge::new("e1", "start", "end"));
    body
}

fn loop_workflow(body: &Workflow, config: serde_json::Value) -> Workflow {
    let mut loop_config = serde_json::json!({ "workflow": body, "iterations": 1 });
    if let (Some(base), Some(extra)) = (loop_config.as_object_mut(), config.as_object()) {
        for (key, value) in extra {
            base.insert(key.clone(), value.clone());
        }
    }

    let mut workflow = Workflow::new("wf.subworkflow");
    workflow.add_node(Node::new("start", "core.Start"));
    workflow.add_node(Node::new("loop", "core.Subworkflow").with_config(loop_config));
    workflow.add_node(Node::new("end", "core.End"));
    workflow.add_edge(Edge::new("e1", "start", "loop"));
    workflow.add_edge(Edge::new("e2", "loop", "end"));
    workflow
        .variables
        .insert("count".to_string(), variable(serde_json::json!(0)));
    workflow
}

fn run(engine: &WorkflowEngine, workflow: Workflow) -> nodara_core::RunOutcome {
    engine.run(RunRequest::new(workflow), &RunControl::new())
}

#[test]
fn fixed_iterations_merge_variables_back_into_the_parent() {
    let body = increment_body();
    let workflow = loop_workflow(&body, serde_json::json!({ "iterations": 3 }));

    let outcome = run(&engine(registry()), workflow);

    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.variables.get("count"), Some(&serde_json::json!(3)));
}

#[test]
fn iterations_accepts_a_parent_template() {
    let body = increment_body();
    let mut workflow = loop_workflow(&body, serde_json::json!({ "iterations": "{{iterations}}" }));
    workflow
        .variables
        .insert("iterations".to_string(), variable(serde_json::json!(2)));

    let outcome = run(&engine(registry()), workflow);

    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.variables.get("count"), Some(&serde_json::json!(2)));
}

#[test]
fn while_stops_before_the_iteration_limit() {
    let body = increment_body();
    let workflow = loop_workflow(
        &body,
        serde_json::json!({ "iterations": 10, "while": "count < 2" }),
    );

    let outcome = run(&engine(registry()), workflow);

    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.variables.get("count"), Some(&serde_json::json!(2)));
}

#[test]
fn until_stops_after_the_matching_iteration() {
    let body = increment_body();
    let workflow = loop_workflow(
        &body,
        serde_json::json!({ "iterations": 10, "until": "count >= 2" }),
    );

    let outcome = run(&engine(registry()), workflow);

    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.variables.get("count"), Some(&serde_json::json!(2)));
}

#[derive(Debug, Default)]
struct FailExecutor;

impl NodeExecutor for FailExecutor {
    fn descriptor(&self) -> NodeDescriptor {
        NodeDescriptor::new("test.Fail", "Fail", "Test")
    }

    fn execute(
        &self,
        _input: NodeInput,
        _context: &mut ExecutionContext,
    ) -> NodeResult<NodeOutput> {
        Err(NodeError::Execution("boom".to_string()))
    }
}

#[test]
fn a_failed_inline_workflow_can_be_recovered_by_a_failure_edge() {
    let mut body = Workflow::new("body.fail");
    body.add_node(Node::new("start", "core.Start"));
    body.add_node(Node::new("fail", "test.Fail"));
    body.add_node(Node::new("end", "core.End"));
    body.add_edge(Edge::new("e1", "start", "fail"));
    body.add_edge(Edge::new("e2", "fail", "end"));

    let mut workflow = Workflow::new("wf.failure");
    workflow.add_node(Node::new("start", "core.Start"));
    workflow.add_node(
        Node::new("loop", "core.Subworkflow")
            .with_config(serde_json::json!({ "workflow": body, "iterations": 1 })),
    );
    workflow.add_node(
        Node::new("recovered", "core.SetVariable").with_config(serde_json::json!({
            "name": "recovered",
            "value": true
        })),
    );
    workflow.add_node(Node::new("end", "core.End"));
    workflow.add_edge(Edge::new("e1", "start", "loop"));
    let mut failure = Edge::new("e2", "loop", "recovered");
    failure.branch = EdgeBranch::Failure;
    workflow.add_edge(failure);
    workflow.add_edge(Edge::new("e3", "recovered", "end"));

    let mut registry = registry();
    registry.register(FailExecutor);
    let outcome = run(&engine(registry), workflow);

    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(
        outcome.variables.get("recovered"),
        Some(&serde_json::json!(true))
    );
}

fn wrap(body: Workflow, index: usize) -> Workflow {
    let mut workflow = Workflow::new(format!("wf.wrap{index}"));
    workflow.add_node(Node::new("start", "core.Start"));
    workflow.add_node(
        Node::new("loop", "core.Subworkflow")
            .with_config(serde_json::json!({ "workflow": body, "iterations": 1 })),
    );
    workflow.add_node(Node::new("end", "core.End"));
    workflow.add_edge(Edge::new("e1", "start", "loop"));
    workflow.add_edge(Edge::new("e2", "loop", "end"));
    workflow
}

#[test]
fn nesting_is_bounded_at_runtime_when_validation_is_disabled() {
    let mut body = simple_body("body.base");
    for index in 0..9 {
        body = wrap(body, index);
    }

    let engine = engine(registry()).with_options(EngineOptions {
        validate: false,
        ..EngineOptions::default()
    });
    let outcome = run(&engine, body);

    assert_eq!(outcome.status, RunStatus::Failed);
    let failure = outcome.failure.expect("failure");
    assert!(
        failure.message.contains("nesting exceeds"),
        "{} ({})",
        failure.message,
        failure.code
    );
}

#[test]
fn nested_nodes_share_the_parent_node_budget() {
    let body = simple_body("body.budget");
    let workflow = loop_workflow(&body, serde_json::json!({ "iterations": 5 }));

    let engine = engine(registry()).with_options(EngineOptions {
        max_nodes: 3,
        ..EngineOptions::default()
    });
    let outcome = run(&engine, workflow);

    assert_eq!(outcome.status, RunStatus::Failed);
    let failure = outcome.failure.expect("failure");
    assert_eq!(failure.code, "E_EXECUTION");
    assert!(
        failure.message.contains("exceeded 3 nodes"),
        "{}",
        failure.message
    );
}

#[test]
fn nested_node_events_are_prefixed() {
    let body = increment_body();
    let workflow = loop_workflow(&body, serde_json::json!({ "iterations": 1 }));
    let sink = Arc::new(CollectingEventSink::new());

    let outcome = engine(registry()).run(
        RunRequest::new(workflow).with_event_sink(sink.clone()),
        &RunControl::new(),
    );

    assert_eq!(outcome.status, RunStatus::Completed);
    let events = sink.snapshot();
    let started: Vec<&str> = events
        .iter()
        .filter_map(|envelope| match &envelope.event {
            ExecutionEvent::NodeStarted { node_id, .. } => Some(node_id.as_str()),
            _ => None,
        })
        .collect();
    assert!(started.contains(&"loop"), "events: {started:?}");
    assert!(
        started.iter().any(|node_id| node_id.starts_with("loop#1/")),
        "events: {started:?}"
    );
}

#[test]
fn a_cycle_inside_a_nested_workflow_is_reported_with_a_prefixed_path() {
    let mut body = Workflow::new("body.cycle");
    body.add_node(Node::new("start", "core.Start"));
    body.add_node(Node::new("a", "core.Log").with_config(serde_json::json!({ "message": "a" })));
    body.add_node(Node::new("b", "core.Log").with_config(serde_json::json!({ "message": "b" })));
    body.add_node(Node::new("end", "core.End"));
    body.add_edge(Edge::new("e1", "start", "a"));
    body.add_edge(Edge::new("e2", "a", "b"));
    body.add_edge(Edge::new("e3", "b", "a"));
    body.add_edge(Edge::new("e4", "b", "end"));

    let workflow = loop_workflow(&body, serde_json::json!({ "iterations": 1 }));
    let report = nodara_schema::validate_with(
        &workflow,
        &registry(),
        &nodara_schema::ValidationOptions::default(),
    );

    let cycle = report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.code == "WF130")
        .expect("nested cycle diagnostic");
    assert_eq!(cycle.path, "/nodes/1/config/workflow/edges");
    assert_eq!(cycle.node_id.as_deref(), Some("loop"));
}

#[test]
fn nested_validation_reports_the_depth_limit() {
    let mut body = simple_body("body.base");
    for index in 0..9 {
        body = wrap(body, index);
    }

    let report = nodara_schema::validate_with(
        &body,
        &registry(),
        &nodara_schema::ValidationOptions::default(),
    );

    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "WF161"),
        "{:?}",
        report.diagnostics
    );
}

#[test]
fn a_nested_workflow_without_an_id_is_rejected() {
    let body = serde_json::json!({
        "nodes": [
            { "id": "start", "type": "core.Start" },
            { "id": "end", "type": "core.End" }
        ],
        "edges": [{ "id": "e1", "kind": "control", "source": "start", "target": "end" }]
    });
    let workflow = loop_workflow(
        &simple_body("unused"),
        serde_json::json!({ "workflow": body, "iterations": 1 }),
    );

    let report = nodara_schema::validate_with(
        &workflow,
        &registry(),
        &nodara_schema::ValidationOptions::default(),
    );

    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "WF160"),
        "{:?}",
        report.diagnostics
    );
}

#[test]
fn the_published_schema_exposes_the_subworkflow_configuration() {
    let schema = nodara_schema::workflow_schema_for(&registry().descriptors());
    let config = &schema["definitions"]["NodeConfig.core.Subworkflow"];
    assert_eq!(config["properties"]["workflow"]["$ref"], "#");
    assert_eq!(config["properties"]["iterations"]["type"], "integer");
    assert_eq!(config["required"][0], "workflow");
}
