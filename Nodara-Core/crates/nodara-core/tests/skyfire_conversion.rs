//! Control-flow regression for the converted RecognizerFramework SkyFire script.
//!
//! The real workflow captures the screen and sends input. This test swaps those
//! nodes for deterministic mocks so the nested page/friend loops and variable
//! merging can be asserted without a game window.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use nodara_core::{
    register_builtins, CapabilityRegistry, ExecutionContext, NodeError, NodeExecutor, NodeInput,
    NodeOutput, NodeResult, RunControl, RunRequest, WorkflowEngine,
};
use nodara_schema::{NodeDescriptor, RunStatus, Workflow};

#[derive(Debug, Default)]
struct MockState {
    unfired_calls: usize,
    clicks: usize,
    fires: usize,
    exits: usize,
    pages: usize,
}

#[derive(Debug)]
struct MockExecutor {
    node_type: &'static str,
    state: Arc<Mutex<MockState>>,
}

impl NodeExecutor for MockExecutor {
    fn descriptor(&self) -> NodeDescriptor {
        NodeDescriptor::new(self.node_type, self.node_type, "Test")
    }

    fn execute(&self, input: NodeInput, context: &mut ExecutionContext) -> NodeResult<NodeOutput> {
        let output_var = input
            .config_str("output_var")
            .unwrap_or("result")
            .to_string();
        match self.node_type {
            "windows.Desktop.Capture" => {
                context.set_variable(output_var, serde_json::json!({ "id": "fake-shot" }));
                Ok(NodeOutput::new())
            }
            "vision.TemplateMatch" => {
                let template = input.config_str("template").unwrap_or_default();
                if template.contains("unfired") {
                    let mut state = self.state.lock().expect("mock state");
                    let call = state.unfired_calls;
                    state.unfired_calls += 1;
                    drop(state);
                    if call < 2 {
                        context.set_variable(
                            output_var,
                            serde_json::json!({
                                "found": true,
                                "score": 0.99,
                                "center_x": 100,
                                "center_y": 200
                            }),
                        );
                        Ok(NodeOutput::new())
                    } else if input.config_bool("fail_if_missing").unwrap_or(false) {
                        Err(NodeError::Execution(
                            "unfired template not found".to_string(),
                        ))
                    } else {
                        context.set_variable(
                            output_var,
                            serde_json::json!({ "found": false, "score": 0.1 }),
                        );
                        Ok(NodeOutput::new())
                    }
                } else {
                    context.set_variable(
                        output_var,
                        serde_json::json!({
                            "found": true,
                            "score": 0.99,
                            "center_x": 300,
                            "center_y": 200
                        }),
                    );
                    Ok(NodeOutput::new())
                }
            }
            "windows.Input.Mouse" => {
                self.state.lock().expect("mock state").clicks += 1;
                Ok(NodeOutput::new())
            }
            "windows.Input.Keyboard" => {
                let keys = input.config_str("keys").unwrap_or_default();
                let mut state = self.state.lock().expect("mock state");
                match keys {
                    "f" => state.fires += 1,
                    "esc" => state.exits += 1,
                    "c" => {
                        state.pages += 1;
                        state.unfired_calls = 0;
                    }
                    _ => {}
                }
                Ok(NodeOutput::new())
            }
            other => Err(NodeError::Unsupported(format!(
                "unexpected mock node `{other}`"
            ))),
        }
    }
}

fn registry(state: Arc<Mutex<MockState>>) -> CapabilityRegistry {
    let mut registry = CapabilityRegistry::new();
    register_builtins(&mut registry);
    for node_type in [
        "windows.Desktop.Capture",
        "vision.TemplateMatch",
        "windows.Input.Mouse",
        "windows.Input.Keyboard",
    ] {
        registry.register(MockExecutor {
            node_type,
            state: state.clone(),
        });
    }
    registry
}

#[test]
fn converted_skyfire_clicks_friends_and_flips_pages() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../examples/skyfire.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    let workflow: Workflow = serde_json::from_str(&text).expect("parse skyfire.json");

    let state = Arc::new(Mutex::new(MockState::default()));
    let engine = WorkflowEngine::new(Arc::new(registry(state.clone())));
    let mut variables = BTreeMap::new();
    variables.insert("max_pages".to_string(), serde_json::json!(2));
    variables.insert("max_friends_per_page".to_string(), serde_json::json!(5));

    let outcome = engine.run(
        RunRequest::new(workflow).with_variables(variables),
        &RunControl::new(),
    );

    assert_eq!(
        outcome.status,
        RunStatus::Completed,
        "{:?}",
        outcome.failure
    );
    let state = state.lock().expect("mock state");
    assert_eq!(state.clicks, 4, "two friends on each of two pages");
    assert_eq!(state.fires, 4);
    assert_eq!(state.exits, 4);
    assert_eq!(state.pages, 2);
}
