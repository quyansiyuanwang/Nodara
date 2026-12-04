/**
 * Helpers for the inline workflow stored on a `core.Subworkflow` node.
 *
 * The floating subworkflow panel renders the body with a normal `Canvas`; this
 * module only owns the type guard and the parsing boundary so the panel and the
 * canvas agree on what a valid body is.
 */

import type { Workflow, WorkflowEdge, WorkflowNode } from "../runtime/types";

export const SUBWORKFLOW_NODE_TYPE = "core.Subworkflow";

export interface ParsedSubworkflow {
  workflow: Workflow;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/** Parse the inline workflow stored on a `core.Subworkflow` node. */
export function parseSubworkflow(node: WorkflowNode): ParsedSubworkflow | null {
  if (node.type !== SUBWORKFLOW_NODE_TYPE) return null;
  const config = node.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const body = (config as Record<string, unknown>).workflow;
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const candidate = body as Partial<Workflow>;
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) return null;
  return {
    workflow: candidate as Workflow,
    nodes: candidate.nodes,
    edges: candidate.edges,
  };
}
