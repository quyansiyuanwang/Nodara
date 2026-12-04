/**
 * Read-only layout for an expanded `core.Subworkflow` body.
 *
 * The canvas keeps the outer graph acyclic, so a subworkflow is a normal node
 * whose configuration holds another workflow document. This module parses that
 * document and lays its nodes out in layers; the canvas renders the result as a
 * collapsible container and calls this module again for nested subworkflows.
 */

import type { Workflow, WorkflowEdge, WorkflowNode } from "../runtime/types";

export const SUBWORKFLOW_NODE_TYPE = "core.Subworkflow";

export const NESTED_NODE_WIDTH = 156;
export const NESTED_NODE_HEIGHT = 64;
export const SUBWORKFLOW_PADDING = 22;
export const SUBWORKFLOW_HEADER_HEIGHT = 46;
const HORIZONTAL_GAP = 28;
const VERTICAL_GAP = 34;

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

export interface SubworkflowLayoutNode {
  node: WorkflowNode;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
}

export interface SubworkflowLayoutEdge {
  edge: WorkflowEdge;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  sameLayer: boolean;
}

export interface SubworkflowLayout {
  width: number;
  height: number;
  headerHeight: number;
  nodes: SubworkflowLayoutNode[];
  edges: SubworkflowLayoutEdge[];
  layerCount: number;
}

/**
 * Lay nodes out in top-to-bottom layers.
 *
 * Edges point downward; a cycle (which validation rejects) is bounded by the
 * number of nodes so a malformed body still renders instead of hanging.
 */
export function layoutSubworkflow(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
): SubworkflowLayout {
  const known = new Map(nodes.map((node) => [node.id, node]));
  const layers = new Map<string, number>();
  for (const node of nodes) layers.set(node.id, 0);

  const usableEdges = edges.filter(
    (edge) => known.has(edge.source) && known.has(edge.target) && edge.source !== edge.target,
  );

  for (let pass = 0; pass < nodes.length; pass += 1) {
    let changed = false;
    for (const edge of usableEdges) {
      const source = layers.get(edge.source) ?? 0;
      const target = layers.get(edge.target) ?? 0;
      if (target < source + 1) {
        layers.set(edge.target, source + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const byLayer = new Map<number, WorkflowNode[]>();
  for (const node of nodes) {
    const layer = layers.get(node.id) ?? 0;
    const bucket = byLayer.get(layer) ?? [];
    bucket.push(node);
    byLayer.set(layer, bucket);
  }
  const layerKeys = [...byLayer.keys()].sort((left, right) => left - right);
  const columns = Math.max(1, ...layerKeys.map((layer) => byLayer.get(layer)?.length ?? 1));
  const width = Math.max(
    360,
    SUBWORKFLOW_PADDING * 2 +
      columns * NESTED_NODE_WIDTH +
      Math.max(0, columns - 1) * HORIZONTAL_GAP,
  );
  const height =
    SUBWORKFLOW_HEADER_HEIGHT +
    Math.max(1, layerKeys.length) * NESTED_NODE_HEIGHT +
    Math.max(0, layerKeys.length - 1) * VERTICAL_GAP +
    SUBWORKFLOW_PADDING;

  const positions = new Map<string, SubworkflowLayoutNode>();
  const layoutNodes: SubworkflowLayoutNode[] = [];
  layerKeys.forEach((layer, layerIndex) => {
    const bucket = byLayer.get(layer) ?? [];
    const rowWidth =
      bucket.length * NESTED_NODE_WIDTH + Math.max(0, bucket.length - 1) * HORIZONTAL_GAP;
    const startX = Math.max(SUBWORKFLOW_PADDING, (width - rowWidth) / 2);
    bucket.forEach((node, index) => {
      const entry: SubworkflowLayoutNode = {
        node,
        x: startX + index * (NESTED_NODE_WIDTH + HORIZONTAL_GAP),
        y:
          SUBWORKFLOW_HEADER_HEIGHT +
          layerIndex * (NESTED_NODE_HEIGHT + VERTICAL_GAP),
        width: NESTED_NODE_WIDTH,
        height: NESTED_NODE_HEIGHT,
        layer: layerIndex,
      };
      positions.set(node.id, entry);
      layoutNodes.push(entry);
    });
  });

  const layoutEdges: SubworkflowLayoutEdge[] = [];
  for (const edge of usableEdges) {
    const source = positions.get(edge.source);
    const target = positions.get(edge.target);
    if (!source || !target) continue;
    const sameLayer = source.layer === target.layer;
    if (sameLayer) {
      layoutEdges.push({
        edge,
        x1: source.x + source.width,
        y1: source.y + source.height / 2,
        x2: target.x,
        y2: target.y + target.height / 2,
        sameLayer: true,
      });
    } else {
      layoutEdges.push({
        edge,
        x1: source.x + source.width / 2,
        y1: source.y + source.height,
        x2: target.x + target.width / 2,
        y2: target.y,
        sameLayer: false,
      });
    }
  }

  return {
    width,
    height,
    headerHeight: SUBWORKFLOW_HEADER_HEIGHT,
    nodes: layoutNodes,
    edges: layoutEdges,
    layerCount: layerKeys.length,
  };
}

/** Path for a nested node: `parent/child/grandchild`. */
export function childPath(path: string, nodeId: string): string {
  return path ? `${path}/${nodeId}` : nodeId;
}

/** Human summary for the expansion header. */
export function subworkflowSummary(workflow: Workflow): string {
  return `${workflow.nodes.length} node(s) · ${workflow.edges.length} connection(s)`;
}
