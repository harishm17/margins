import dagre from '@dagrejs/dagre'

// Knowledge map layout (spec §9): dagre, top to bottom, prerequisites above dependents.
export const NODE_WIDTH = 184
export const NODE_HEIGHT = 72
const NODE_SEP = 28
const RANK_SEP = 64
const MARGIN = 16
/** The round "easy to mix up" badge sits on the line between a pair, in the gap between their boxes. */
export const BADGE_RADIUS = 14
/** Room kept clear on each side of the badge, so it never touches a box. */
const BADGE_CLEAR = 10
/** What a pair of easily mixed-up ideas needs between their boxes, beside the usual gap, for the badge to sit clear. */
export const PAIR_GAP = BADGE_RADIUS * 2 + BADGE_CLEAR * 2

export type LayoutNode = { id: string }
export type LayoutEdge = { sourceId: string; targetId: string; type: string }

export type MapLayout = {
  /** The centre of each node. */
  positions: Record<string, { x: number; y: number }>
  width: number
  height: number
}

/**
 * The links that rank the nodes, as [above, below]. Prerequisites come first; a link that would close a loop is left out
 * (an encompasses link often runs against the prerequisites around it, and one loop stretches the whole map).
 */
function rankedLinks(nodes: LayoutNode[], edges: LayoutEdge[]): [string, string][] {
  const below = new Map<string, Set<string>>(nodes.map((node) => [node.id, new Set()]))
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true
    seen.add(from)
    return [...below.get(from)!].some((next) => !seen.has(next) && reaches(next, to, seen))
  }
  const wanted = [
    ...edges.filter((edge) => edge.type === 'prerequisite').map((edge) => [edge.sourceId, edge.targetId]),
    ...edges.filter((edge) => edge.type === 'encompasses').map((edge) => [edge.targetId, edge.sourceId]),
  ]
  for (const [from, to] of wanted) if (below.has(from) && below.has(to) && !reaches(to, from)) below.get(from)!.add(to)
  return [...below].flatMap(([from, targets]) => [...targets].map((to): [string, string] => [from, to]))
}

/** The row of each node: one under the lowest node it builds on, the top row when it builds on nothing. */
function rowsOf(links: [string, string][]): (id: string) => number {
  const above = new Map<string, string[]>()
  for (const [from, to] of links) above.set(to, [...(above.get(to) ?? []), from])
  const rows = new Map<string, number>()
  const row = (id: string): number => {
    const known = rows.get(id)
    if (known !== undefined) return known
    const found = Math.max(-1, ...(above.get(id) ?? []).map(row)) + 1
    rows.set(id, found)
    return found
  }
  return row
}

/**
 * Only prerequisite and encompasses edges rank the nodes. A prerequisite runs from the concept needed
 * first to the one that needs it; an encompasses edge runs from the more advanced concept to the one it
 * exercises, so it is turned round and the simpler concept sits above. Each idea sits as high as what it builds on allows, so
 * the ideas to begin with are the top row, not blank space over a low one. Confusable edges are not given to
 * dagre: they are drawn by the caller between the positions this returns. A pair that is easy to mix up is given a
 * wider gap (each box is spaced as if it were wider by half of it), so the badge on their line sits between the boxes.
 */
export function layoutMap(nodes: LayoutNode[], edges: LayoutEdge[]): MapLayout {
  if (nodes.length === 0) return { positions: {}, width: 0, height: 0 }

  const graph = new dagre.graphlib.Graph()
  graph.setGraph({ rankdir: 'TB', nodesep: NODE_SEP, ranksep: RANK_SEP, marginx: MARGIN, marginy: MARGIN })
  graph.setDefaultEdgeLabel(() => ({}))
  const pairs = new Set<string>()
  for (const edge of edges) if (edge.type === 'confusable') pairs.add(edge.sourceId).add(edge.targetId)
  const room = Math.max(0, PAIR_GAP - NODE_SEP)
  for (const node of nodes) graph.setNode(node.id, { width: NODE_WIDTH + (pairs.has(node.id) ? room : 0), height: NODE_HEIGHT })

  const links = rankedLinks(nodes, edges)
  const row = rowsOf(links)
  for (const [above, below] of links) graph.setEdge(above, below, { minlen: row(below) - row(above) })

  dagre.layout(graph)

  const positions: MapLayout['positions'] = {}
  for (const node of nodes) {
    const placed = graph.node(node.id)
    positions[node.id] = { x: placed.x, y: placed.y }
  }
  const { width = 0, height = 0 } = graph.graph()
  return { positions, width, height }
}
