export interface Node {
  readonly id: string
  readonly label: string
  readonly extra: number
  readonly pull?: boolean
}

export interface Watch {
  readonly id: string
  readonly session: string
  readonly connector: string
  readonly pending: number | undefined
  readonly latest: number
}

export interface Selection {
  readonly kind: "session" | "connector"
  readonly id: string
}

export interface Station extends Node {
  readonly y: number
}

interface Bundle {
  readonly id: string
  readonly session: string
  readonly connector: string
  readonly watches: ReadonlyArray<Watch>
}

export interface Route extends Bundle {
  readonly from: number
  readonly to: number
  readonly row?: number
}

export const dimensions = { width: 500, left: 68, right: 421, rowLeft: 152, rowRight: 339 } as const
const pitch = 58

const bundleWatches = (watches: ReadonlyArray<Watch>): ReadonlyArray<Bundle> => {
  const edges = new Map<string, { id: string; session: string; connector: string; watches: Array<Watch> }>()
  for (const watch of watches) {
    const { connector, session } = watch
    const id = JSON.stringify([session, connector])
    const bundle = edges.get(id) ?? { id, session, connector, watches: [] }
    bundle.watches.push(watch)
    edges.set(id, bundle)
  }
  return [...edges.values()]
}

const ranks = (nodes: ReadonlyArray<Node>): ReadonlyMap<string, number> =>
  new Map(nodes.map((node, index) => [node.id, index]))

const statistics = (bundles: ReadonlyArray<Bundle>, side: "session" | "connector") => {
  const byNode = new Map<string, { connections: number; watches: number }>()
  for (const bundle of bundles) {
    const value = byNode.get(bundle[side]) ?? { connections: 0, watches: 0 }
    value.connections++
    value.watches += bundle.watches.length
    byNode.set(bundle[side], value)
  }
  return (node: Node) => byNode.get(node.id) ?? { connections: 0, watches: 0 }
}

const degreeOrder = (bundles: ReadonlyArray<Bundle>, side: "session" | "connector") => {
  const count = statistics(bundles, side)
  return (a: Node, b: Node): number => {
    const left = count(a)
    const right = count(b)
    return Number(!!a.pull) - Number(!!b.pull) || right.connections - left.connections || right.watches - left.watches
  }
}

/** Equal-degree neighbours may swap only when it removes crossings. A swap cannot affect other pairs. */
const reduceCrossings = (
  nodes: Array<Node>,
  opposite: ReadonlyArray<Node>,
  bundles: ReadonlyArray<Bundle>,
  side: "session" | "connector"
): void => {
  const other = side === "session" ? "connector" : "session"
  const rank = ranks(opposite)
  const degree = degreeOrder(bundles, side)
  const ports = new Map<string, Array<number>>()
  for (const edge of bundles) {
    const peers = ports.get(edge[side]) ?? []
    peers.push(rank.get(edge[other]) ?? 0)
    ports.set(edge[side], peers)
  }
  for (let index = 1; index < nodes.length; index++) {
    const a = nodes[index - 1]!
    const b = nodes[index]!
    if (degree(a, b) !== 0) continue
    let change = 0
    for (const left of ports.get(a.id) ?? []) {
      for (const right of ports.get(b.id) ?? []) change += Math.sign(right - left)
    }
    if (change < 0) [nodes[index - 1], nodes[index]] = [b, a]
  }
}

const orderedNodes = (nodes: ReadonlyArray<Node>, bundles: ReadonlyArray<Bundle>, side: "session" | "connector") => {
  const degree = degreeOrder(bundles, side)
  return [...nodes].sort((a, b) =>
    degree(a, b) || a.label.localeCompare(b.label, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id)
  )
}

const arrange = (
  nodes: ReadonlyArray<Node>,
  bundles: ReadonlyArray<Bundle>,
  opposite: ReadonlyArray<Node>,
  side: "session" | "connector"
) => {
  const rank = ranks(opposite)
  const other = side === "session" ? "connector" : "session"
  const edges = new Map<string, Array<Bundle>>()
  for (const bundle of bundles) {
    const attached = edges.get(bundle[side]) ?? []
    attached.push(bundle)
    edges.set(bundle[side], attached)
  }
  const positions = new Map<string, number>()
  let bottom = 22
  const stations = nodes.map((node): Station => {
    const attached = edges.get(node.id) ?? []
    attached.sort((a, b) => (rank.get(a[other]) ?? 0) - (rank.get(b[other]) ?? 0))
    const offsets: Array<number> = []
    let span = 0
    for (const [index, bundle] of attached.entries()) {
      if (index > 0) {
        const previous = attached[index - 1]!
        const hasCounter = (edge: Bundle) => edge.watches.some((watch) => watch.pending === undefined || watch.pending > 0)
        span += side === "session" && (hasCounter(bundle) || hasCounter(previous)) ? 16 : 6
      }
      offsets.push(span)
    }
    const half = Math.max(13, span / 2)
    const y = bottom + half
    for (const [index, bundle] of attached.entries()) positions.set(bundle.id, y - span / 2 + offsets[index]!)
    bottom = y + half + 37 + node.extra
    return { ...node, y }
  })
  return { stations, positions, bottom }
}

export const layout = (
  sessions: ReadonlyArray<Node>,
  connectors: ReadonlyArray<Node>,
  watches: ReadonlyArray<Watch>,
  expansion: Selection | null
) => {
  const bundles = bundleWatches(watches)
  const left = orderedNodes(sessions, bundles, "session")
  const right = orderedNodes(connectors, bundles, "connector")
  for (let pass = 0; pass < 3; pass++) {
    reduceCrossings(left, right, bundles, "session")
    reduceCrossings(right, left, bundles, "connector")
  }
  const sessionSide = arrange(left, bundles, right, "session")
  const connectorSide = arrange(right, bundles, left, "connector")
  const center = (side: ReturnType<typeof arrange>, otherHeight: number) => {
    const offset = Math.max(0, (otherHeight - side.bottom) / 2)
    if (offset === 0) return side
    return {
      stations: side.stations.map((station) => ({ ...station, y: station.y + offset })),
      positions: new Map([...side.positions].map(([key, y]) => [key, y + offset])),
      bottom: side.bottom + offset
    }
  }
  const sessionColumn = center(sessionSide, connectorSide.bottom)
  const connectorColumn = center(connectorSide, sessionSide.bottom)
  const selected = expansion === null ? [] : bundles.filter((bundle) => bundle[expansion.kind] === expansion.id)
  const positionOnOtherSide = expansion?.kind === "connector" ? sessionColumn.positions : connectorColumn.positions
  const expanded = [...selected].sort((a, b) => (positionOnOtherSide.get(a.id) ?? 0) - (positionOnOtherSide.get(b.id) ?? 0))
    .flatMap((bundle) =>
      [...bundle.watches].sort((a, b) => Number(!!b.pending) - Number(!!a.pending) || b.latest - a.latest || a.id.localeCompare(b.id))
        .map((watch) => ({ bundle, watch }))
    )
  const selectedIds = new Set(selected.map((bundle) => bundle.id))
  const routes: Array<Route> = bundles.filter((bundle) => !selectedIds.has(bundle.id)).map((bundle) => ({
    ...bundle,
    from: sessionColumn.positions.get(bundle.id) ?? 0,
    to: connectorColumn.positions.get(bundle.id) ?? 0
  }))
  for (const [index, { bundle, watch }] of expanded.entries()) {
    routes.push({
      ...bundle,
      id: watch.id,
      watches: [watch],
      from: sessionColumn.positions.get(bundle.id) ?? 0,
      to: connectorColumn.positions.get(bundle.id) ?? 0,
      row: 48 + index * pitch
    })
  }
  return {
    sessions: sessionColumn.stations,
    connectors: connectorColumn.stations,
    routes,
    height: Math.max(sessionSide.bottom, connectorSide.bottom, 44 + expanded.length * pitch)
  }
}

interface Segment {
  readonly x1: number
  readonly x2: number
  readonly y1: number
  readonly y2: number
}

const bend = ({ x1, x2 }: Segment) => {
  const approach = Math.min(42, (x2 - x1) / 4)
  return [x1 + approach, x2 - approach] as const
}

/** A straight approach on each end keeps lanes aligned as they enter a station. */
export const segment = ({ x1, x2, y1, y2 }: Segment, first = true): string => {
  const [start, end] = bend({ x1, x2, y1, y2 })
  const span = end - start
  const dx = Math.min(6, span / 4)
  const dy = (y2 - y1) * dx / (span - 2 * dx)
  return `${first ? `M ${x1} ${y1} ` : ""}H ${start} Q ${start + dx} ${y1} ${start + 2 * dx} ${y1 + dy} L ${end - 2 * dx} ${y2 - dy} Q ${end - dx} ${y2} ${end} ${y2} H ${x2}`
}

export const segmentsFor = ({ from, to, row }: Route): ReadonlyArray<Segment> => {
  const { left, right, rowLeft, rowRight } = dimensions
  return row === undefined
    ? [{ x1: left, x2: right, y1: from, y2: to }]
    : [
      { x1: left, x2: rowLeft, y1: from, y2: row },
      { x1: rowLeft, x2: rowRight, y1: row, y2: row },
      { x1: rowRight, x2: right, y1: row, y2: to }
    ]
}

export const pathFor = (route: Route): string =>
  segmentsFor(route).map((part, index) => segment(part, index === 0)).join(" ")

const yAt = (line: Segment, x: number): number => {
  const [start, end] = bend(line)
  const span = end - start
  const dx = Math.min(6, span / 4)
  const dy = (line.y2 - line.y1) * dx / (span - 2 * dx)
  if (x <= start) return line.y1
  if (x >= end) return line.y2
  if (x < start + 2 * dx) return line.y1 + dy * ((x - start) / (2 * dx)) ** 2
  if (x > end - 2 * dx) return line.y2 - dy * ((end - x) / (2 * dx)) ** 2
  return line.y1 + dy + (line.y2 - line.y1 - 2 * dy) * (x - start - 2 * dx) / (span - 4 * dx)
}

/** Mask just the lower track where paths genuinely cross. Shared ports keep their common approach. */
export const crossings = (under: Route, over: Route): ReadonlyArray<{ x: number; y: number }> => {
  const result: Array<{ x: number; y: number }> = []
  for (const lower of segmentsFor(under)) {
    for (const upper of segmentsFor(over)) {
      let left = Math.max(lower.x1, upper.x1)
      let right = Math.min(lower.x2, upper.x2)
      if (left >= right) continue
      const diff = (x: number) => yAt(lower, x) - yAt(upper, x)
      const sign = Math.sign(diff(left))
      if (sign * Math.sign(diff(right)) >= 0) continue
      for (let i = 0; i < 14; i++) {
        const middle = (left + right) / 2
        if (sign * diff(middle) > 0) left = middle
        else right = middle
      }
      const x = (left + right) / 2
      result.push({ x, y: yAt(upper, x) })
    }
  }
  return result
}
