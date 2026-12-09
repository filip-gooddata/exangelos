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
  readonly labelOffset: number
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
  readonly lane?: number
  readonly row?: number
  readonly bends?: ReadonlyArray<Bend | undefined>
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
  return [...edges.values()].map((bundle) => ({
    ...bundle,
    watches: bundle.watches.sort((a, b) => a.id.localeCompare(b.id))
  }))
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
  side: "session" | "connector",
  expansion: Selection | null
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
  const rows = new Map<string, number>()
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
    const expanded = expansion?.kind === side && expansion.id === node.id
      ? attached.flatMap(({ watches }) => [...watches].sort((a, b) =>
        Number(!!b.pending) - Number(!!a.pending) || b.latest - a.latest || a.id.localeCompare(b.id)
      ))
      : []
    const rowHeight = expanded.length * pitch
    const slot = Math.max(half * 2 + 37 + node.extra, rowHeight + 20)
    const portY = bottom + Math.max(half, Math.min(rowHeight / 2, pitch * 2, slot - half - 37 - node.extra))
    for (const [index, bundle] of attached.entries()) positions.set(bundle.id, portY - span / 2 + offsets[index]!)
    for (const [index, watch] of expanded.entries()) rows.set(watch.id, bottom + 42 + index * pitch)
    // A tall connector bar can extend below the fold. Its control stays at the start of the slot.
    const y = side === "connector" ? bottom + 13 : portY
    const labelOffset = side === "connector" ? 0 : Math.max(0, span / 2 - 10)
    bottom += slot
    return { ...node, y, labelOffset }
  })
  return { stations, positions, rows, bottom }
}

export const layout = (
  sessions: ReadonlyArray<Node>,
  connectors: ReadonlyArray<Node>,
  watches: ReadonlyArray<Watch>,
  expansion: Selection | null,
  group?: { readonly id: string; readonly members: ReadonlyArray<Node> }
) => {
  const bundles = bundleWatches(watches)
  const members = new Set(group?.members.map((node) => node.id))
  const collapsed = group
    ? bundleWatches(watches.map((watch) => members.has(watch.session) ? { ...watch, session: group.id } : watch))
    : bundles
  const ordered = orderedNodes(sessions, collapsed, "session")
  const right = orderedNodes(connectors, collapsed, "connector")
  for (let pass = 0; pass < 3; pass++) {
    reduceCrossings(ordered, right, collapsed, "session")
    reduceCrossings(right, ordered, collapsed, "connector")
  }
  // Keep the collapsed station order. Only members may reorder within their harness.
  const children = group ? orderedNodes(group.members, bundles, "session") : []
  if (group) {
    for (let pass = 0; pass < 3; pass++) reduceCrossings(children, right, bundles, "session")
  }
  const left = ordered.flatMap((node) => node.id === group?.id ? [node, ...children] : [node])
  const sessionColumn = arrange(left, bundles, right, "session", expansion)
  const connectorColumn = arrange(right, bundles, left, "connector", expansion)
  const selectedColumn = expansion?.kind === "connector" ? connectorColumn : sessionColumn
  const routes: Array<Route> = []
  const rows: Array<Route> = []
  for (const bundle of bundles) {
    const from = sessionColumn.positions.get(bundle.id) ?? 0
    const to = connectorColumn.positions.get(bundle.id) ?? 0
    if (expansion === null) {
      routes.push({ ...bundle, from, to })
    } else if (bundle[expansion.kind] === expansion.id) {
      for (const watch of bundle.watches) {
        const row = selectedColumn.rows.get(watch.id)!
        rows.push({ ...bundle, from, to, id: watch.id, watches: [watch], lane: row, row })
      }
    } else {
      // Preserve endpoint order on the selected side. Any inversion is crossed on the other side only.
      routes.push({ ...bundle, from, to, lane: expansion.kind === "session" ? from : to })
    }
  }
  // Painting follows geometry, so a reordered poll cannot change the foreground track at a crossing.
  routes.sort((a, b) => a.from - b.from || a.to - b.to || a.id.localeCompare(b.id))
  rows.sort((a, b) => a.row! - b.row!)
  return {
    sessions: sessionColumn.stations,
    connectors: connectorColumn.stations,
    routes: spaceBends([...routes, ...rows]),
    height: Math.max(sessionColumn.bottom, connectorColumn.bottom)
  }
}

interface Segment {
  readonly x1: number
  readonly x2: number
  readonly y1: number
  readonly y2: number
  readonly bend?: Bend
}

interface Bend {
  readonly center: number
  readonly maxRun: number
}

type Point = readonly [x: number, y: number]

const bendWindow = ({ x1, x2 }: Segment) => {
  // Start turning after the counter and leave a level approach to each bar and watch marker.
  const lo = x1 + (x1 === dimensions.left ? 32 : 12)
  const hi = x2 - 12
  const width = hi - lo
  return { lo, middle: (lo + hi) / 2, width, maxRun: width * 0.28 }
}

const pointsFor = (segment: Segment): ReadonlyArray<Point> => {
  const { x1, x2, y1, y2, bend } = segment
  if (y1 === y2) return [[x1, y1], [x2, y2]]
  const window = bendWindow(segment)
  const direction = Math.sign(y2 - y1)
  const height = Math.abs(y2 - y1)
  const middle = bend?.center ?? window.middle
  const run = Math.min(height / 2, bend?.maxRun ?? window.maxRun)
  const start: Point = [middle - run, y1]
  const end: Point = [middle + run, y2]
  const corners: ReadonlyArray<Point> = run * 2 === height
    ? [start, end]
    : [start, [middle, y1 + direction * run], [middle, y2 - direction * run], end]
  return [[x1, y1], ...corners, [x2, y2]]
}

export const segment = (part: Segment, first = true): string => {
  const points = pointsFor(part)
  const [x, y] = points[0]!
  return [
    ...(first ? [`M ${x} ${y}`] : []),
    ...points.slice(1).map(([x, y], i) => {
      const [oldX, oldY] = points[i]!
      if (y === oldY) return `H ${x}`
      if (x === oldX) return `V ${y}`
      return `L ${x} ${y}`
    })
  ].join(" ")
}

export const segmentsFor = ({ from, to, lane, bends }: Route): ReadonlyArray<Segment> => {
  const { left, right, rowLeft, rowRight } = dimensions
  return (lane === undefined
    ? [{ x1: left, x2: right, y1: from, y2: to }]
    : [
      { x1: left, x2: rowLeft, y1: from, y2: lane },
      { x1: rowLeft, x2: rowRight, y1: lane, y2: lane },
      { x1: rowRight, x2: right, y1: lane, y2: to }
    ]).map((part, index) => ({ ...part, ...(bends?.[index] ? { bend: bends[index] } : {}) }))
}

/** Reserve room for vertical lanes before spending the window on longer diagonals. */
const spaceBends = (routes: ReadonlyArray<Route>): ReadonlyArray<Route> => {
  if (routes.length === 0) return routes
  const parts = routes.map((route) => segmentsFor(route))
  const placed = parts.map(() => Array<Bend | undefined>(parts[0]!.length).fill(undefined))
  const lanePitch = 2.6
  const minRun = 10
  for (const index of parts[0]!.keys()) {
    const window = bendWindow(parts[0]![index]!)
    const turns = parts.flatMap((segments, route) => {
      const part = segments[index]!
      const direction = Math.sign(part.y2 - part.y1)
      return direction === 0 ? [] : [{ part, route, direction }]
    }).sort((a, b) => b.direction - a.direction ||
      a.direction * (b.part.y1 + b.part.y2 - a.part.y1 - a.part.y2 || b.part.y2 - a.part.y2))
    // At higher densities, shorten the diagonals to make room. Past capacity, keep the same
    // order and use the full remaining window, so even very tall groups have bounded geometry.
    const maxRun = Math.max(minRun, Math.min(window.maxRun, (window.width - turns.length * lanePitch) / 2))
    const available = window.width - 2 * maxRun
    const weights = turns.map(({ part }) => Math.abs(part.y2 - part.y1) > maxRun * 2 ? 1 : 0.25)
    const total = weights.reduce((sum, weight) => sum + weight, 0)
    const occupied: Array<Track> = []
    let used = 0
    for (const [rank, { part, route }] of turns.entries()) {
      const weight = weights[rank]!
      const preferred = window.lo + maxRun + available * (used + weight / 2) / total
      used += weight
      // Two tracks drawn on one line read as one. Nudge the later turn until it crosses instead.
      const shifts = [0, ...Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? 1 : -1) * Math.ceil((i + 1) / 2))]
      const candidates = shifts
        .map((shift) => preferred + shift * lanePitch)
        .filter((center) => center === preferred || (center >= window.lo + maxRun && center <= window.lo + maxRun + available))
        .map((center) => ({ center, tracks: tracksFor({ ...part, bend: { center, maxRun } }) }))
      const choice = candidates.find(({ tracks }) =>
        !tracks.some((track) => occupied.some((other) => overlaps(track, other, lanePitch)))
      ) ?? candidates[0]!
      placed[route]![index] = { center: choice.center, maxRun }
      occupied.push(...choice.tracks)
    }
  }
  return routes.map((route, index) => ({ ...route, bends: placed[index]! }))
}

/** A vertical or 45-degree piece of a path, as its perpendicular offset and extent along the line. */
interface Track {
  readonly slope: number
  readonly offset: number
  readonly lo: number
  readonly hi: number
}

const tracksFor = (part: Segment): ReadonlyArray<Track> => {
  const points = pointsFor(part)
  return points.slice(1).flatMap(([x, y], i): ReadonlyArray<Track> => {
    const [oldX, oldY] = points[i]!
    if (y === oldY) return []
    if (x === oldX) return [{ slope: 0, offset: x, lo: Math.min(y, oldY), hi: Math.max(y, oldY) }]
    const slope = Math.sign((y - oldY) / (x - oldX))
    return [{ slope, offset: (y - slope * x) / Math.SQRT2, lo: oldX, hi: x }]
  })
}

const overlaps = (a: Track, b: Track, gap: number): boolean =>
  a.slope === b.slope && Math.abs(a.offset - b.offset) < gap && Math.min(a.hi, b.hi) > Math.max(a.lo, b.lo)

export const pathFor = (route: Route): string =>
  segmentsFor(route).map((part, index) => segment(part, index === 0)).join(" ")

const intersection = (a: Point, b: Point, c: Point, d: Point) => {
  const [rx, ry] = [b[0] - a[0], b[1] - a[1]]
  const [sx, sy] = [d[0] - c[0], d[1] - c[1]]
  const [dx, dy] = [c[0] - a[0], c[1] - a[1]]
  const divisor = rx * sy - ry * sx
  if (divisor === 0) return null
  const t = (dx * sy - dy * sx) / divisor
  const u = (dx * ry - dy * rx) / divisor
  return t < 0 || t > 1 || u < 0 || u > 1 ? null : { x: a[0] + t * rx, y: a[1] + t * ry }
}

/** Mask just the lower track where paths genuinely cross. Shared ports keep their common approach. */
export const crossings = (under: Route, over: Route): ReadonlyArray<{ x: number; y: number }> => {
  if ((under.from - over.from) * (under.to - over.to) >= 0) return []
  const result: Array<{ x: number; y: number }> = []
  const lower = segmentsFor(under)
  const upper = segmentsFor(over)
  for (const segment of lower) {
    for (const other of upper) {
      if (segment.x1 >= other.x2 || other.x1 >= segment.x2) continue
      if (segment.x1 === other.x1 && segment.x2 === other.x2 &&
        (segment.y1 - other.y1) * (segment.y2 - other.y2) >= 0) continue
      const a = pointsFor(segment)
      const b = pointsFor(other)
      for (let i = 1; i < a.length; i++) {
        for (let j = 1; j < b.length; j++) {
          const point = intersection(a[i - 1]!, a[i]!, b[j - 1]!, b[j]!)
          if (point && !result.some(({ x, y }) => Math.hypot(point.x - x, point.y - y) < 0.01)) result.push(point)
        }
      }
    }
  }
  return result
}
