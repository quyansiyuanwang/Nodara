//! Host surface for nodes that execute an inline workflow.
//!
//! The engine implements [`SubworkflowRunner`] and injects it into
//! [`ExecutionContext`](crate::ExecutionContext). A node such as
//! `core.Subworkflow` can then ask the engine to run a nested workflow with the
//! parent run's control, events, artefacts, policy, approvals and node budget.

use std::collections::BTreeMap;

use nodara_schema::{RunStatus, Workflow};

use crate::engine::RunFailure;
use crate::error::NodeResult;

/// Result of one nested workflow run.
#[derive(Debug, Clone)]
pub struct SubworkflowResult {
    /// Terminal status of the nested run.
    pub status: RunStatus,
    /// Raw (unredacted) final scope, used to merge values back into the parent.
    pub variables: BTreeMap<String, serde_json::Value>,
    /// Nodes executed by this nested run, excluding its own parent node.
    pub nodes_executed: usize,
    /// Wall-clock duration of the nested run.
    pub duration_ms: u64,
    /// Failure details when the nested run failed.
    pub failure: Option<RunFailure>,
}

/// Executes a workflow inside an existing run.
pub trait SubworkflowRunner: Send + Sync {
    /// Run `workflow` with `variables` as parent overrides.
    ///
    /// `prefix` is applied to every nested node and edge id so events and audit
    /// records stay distinguishable from the parent graph.
    fn run_subworkflow(
        &self,
        workflow: Workflow,
        variables: BTreeMap<String, serde_json::Value>,
        prefix: String,
    ) -> NodeResult<SubworkflowResult>;
}
