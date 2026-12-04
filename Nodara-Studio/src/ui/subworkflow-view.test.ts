import { describe, expect, it } from "vitest";

import {
  childPath,
  layoutSubworkflow,
  parseSubworkflow,
  SUBWORKFLOW_NODE_TYPE,
} from "./subworkflow-view";
import type { Workflow, WorkflowEdge, WorkflowNode } from "../runtime/types";

function node(id: string, type = "core.Log"): WorkflowNode {
  return { id, type, config: {} };
}

function edge(id: string, source: string, target: string): WorkflowEdge {
  return { id, kind: "control", source, target };
}

function subworkflowNode(body: Workflow): WorkflowNode {
  return {
    id: "sub",
    type: SUBWORKFLOW_NODE_TYPE,
    label: "Body",
    config: { workflow: body },
  };
}

function body(nodes: WorkflowNode[], edges: WorkflowEdge[]): Workflow {
  return {
    id: "body",
    schema_version: "2.1",
    metadata: { name: "Body", tags: [] },
    nodes,
    edges,
    variables: {},
  };
}

describe("subworkflow view", () => {
  it("parses the inline workflow and rejects malformed bodies", () => {
    const parsed = parseSubworkflow(subworkflowNode(body([node("start", "core.Start")], [])));
    expect(parsed?.nodes).toHaveLength(1);

    expect(parseSubworkflow({ id: "x", type: "core.Log", config: {} })).toBeNull();
    expect(
      parseSubworkflow({ id: "x", type: SUBWORKFLOW_NODE_TYPE, config: { workflow: null } }),
    ).toBeNull();
    expect(
      parseSubworkflow({ id: "x", type: SUBWORKFLOW_NODE_TYPE, config: { workflow: { nodes: [] } } }),
    ).toBeNull();
  });

  it("lays nodes out in a compact grid with normal node sizes", () => {
    const layout = layoutSubworkflow(
      [node("start", "core.Start"), node("log"), node("end", "core.End")],
      [edge("e1", "start", "log"), edge("e2", "log", "end")],
    );

    expect(layout.layerCount).toBe(3);
    expect(layout.nodes.map((entry) => entry.layer)).toEqual([0, 1, 2]);
    expect(layout.nodes[0].x).toBeLessThan(layout.nodes[1].x);
    expect(layout.nodes[1].x).toBeLessThan(layout.nodes[2].x);
    expect(layout.nodes[0].width).toBe(200);
    expect(layout.nodes[0].height).toBe(108);
    expect(layout.height).toBeGreaterThan(0);
    expect(layout.width).toBeGreaterThanOrEqual(360);
  });

  it("keeps sibling nodes on the same layer and emits edge endpoints", () => {
    const layout = layoutSubworkflow(
      [node("start", "core.Start"), node("a"), node("b"), node("end", "core.End")],
      [
        edge("e1", "start", "a"),
        edge("e2", "start", "b"),
        edge("e3", "a", "end"),
        edge("e4", "b", "end"),
      ],
    );

    expect(layout.layerCount).toBe(3);
    const a = layout.nodes.find((entry) => entry.node.id === "a")!;
    const b = layout.nodes.find((entry) => entry.node.id === "b")!;
    expect(a.layer).toBe(1);
    expect(b.layer).toBe(1);
    expect(a.x).not.toBe(b.x);
    expect(layout.edges).toHaveLength(4);
  });

  it("builds scoped paths for recursive expansion", () => {
    expect(childPath("", "a")).toBe("a");
    expect(childPath("a", "b")).toBe("a/b");
    expect(childPath("a/b", "c")).toBe("a/b/c");
  });
});
