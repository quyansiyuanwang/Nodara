import { describe, expect, it } from "vitest";

import { parseSubworkflow, SUBWORKFLOW_NODE_TYPE } from "./subworkflow-view";
import type { Workflow, WorkflowNode } from "../runtime/types";

function subworkflowNode(body: unknown): WorkflowNode {
  return {
    id: "sub",
    type: SUBWORKFLOW_NODE_TYPE,
    label: "Body",
    config: { workflow: body },
  };
}

function body(): Workflow {
  return {
    id: "body",
    schema_version: "2.1",
    metadata: { name: "Body", tags: [] },
    nodes: [{ id: "start", type: "core.Start", config: {} }],
    edges: [],
    variables: {},
  };
}

describe("subworkflow view", () => {
  it("parses the inline workflow", () => {
    const parsed = parseSubworkflow(subworkflowNode(body()));
    expect(parsed?.nodes).toHaveLength(1);
    expect(parsed?.workflow.id).toBe("body");
  });

  it("rejects malformed bodies", () => {
    expect(parseSubworkflow({ id: "x", type: "core.Log", config: {} })).toBeNull();
    expect(
      parseSubworkflow({ id: "x", type: SUBWORKFLOW_NODE_TYPE, config: { workflow: null } }),
    ).toBeNull();
    expect(
      parseSubworkflow({ id: "x", type: SUBWORKFLOW_NODE_TYPE, config: { workflow: { nodes: [] } } }),
    ).toBeNull();
    expect(
      parseSubworkflow({
        id: "x",
        type: SUBWORKFLOW_NODE_TYPE,
        config: { workflow: { nodes: [], edges: "nope" } },
      }),
    ).toBeNull();
  });
});
