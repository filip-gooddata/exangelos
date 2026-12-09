import { describe, expect, it } from "@effect/vitest"
import { crossings, dimensions, layout, pathFor, segment, type Node, type Watch } from "../src/view/GraphLayout.ts"

const station = (id: string, pull = false): Node => ({ id, label: id, extra: 0, pull })
const watch = (id: string, session: string, connector: string, pending = 0): Watch => ({ id, session, connector, pending, latest: 0 })

/** Sloped and vertical pieces of a drawn path, as the line they lie on and their extent along it. */
const pieces = (path: string) => {
  let x = 0
  let y = 0
  return [...path.matchAll(/([MHVL]) ([\d.]+)(?: ([\d.]+))?/g)].flatMap(([, command, first, second]) => {
    const [oldX, oldY] = [x, y]
    x = command === "V" ? x : Number(first)
    y = command === "H" ? y : Number(second ?? first)
    if (command === "M" || y === oldY) return []
    if (x === oldX) return [{ slope: 0, offset: x, lo: Math.min(y, oldY), hi: Math.max(y, oldY) }]
    const slope = Math.sign((y - oldY) / (x - oldX))
    return [{ slope, offset: (y - slope * x) / Math.SQRT2, lo: oldX, hi: x }]
  })
}

describe("tray graph layout", () => {
  it("orders by degree, keeps pull-only last and puts adjacent ports in destination order", () => {
    const graph = layout(
      [station("Solo"), station("Hub"), station("Pull-only", true)],
      [station("A"), station("B"), station("C")],
      [watch("1", "Hub", "A", 20), watch("2", "Hub", "B"), watch("3", "Pull-only", "C"), watch("4", "Solo", "A")],
      null
    )
    expect(graph.sessions.map(({ id }) => id)).toEqual(["Hub", "Solo", "Pull-only"])
    expect(graph.connectors.map(({ id }) => id)).toEqual(["A", "B", "C"])
    const hub = graph.routes.filter(({ session }) => session === "Hub")
    expect(hub[0]!.from + 13).toBeLessThan(hub[1]!.from)
    expect(hub[0]!.to).toBeLessThan(hub[1]!.to)
  })

  it("groups expanded rows by the opposite station with pending watches first", () => {
    const left = [station("Hub")]
    const right = [station("A"), station("B")]
    const graph = layout(left, right, [
      watch("quiet", "Hub", "A"), watch("attention", "Hub", "A", 1), watch("other", "Hub", "B", 3)
    ], { kind: "session", id: "Hub" })
    expect(graph.routes.map(({ id }) => id)).toEqual(["attention", "quiet", "other"])
    const [first, second, third] = graph.routes.map(({ row }) => row!)
    expect(second! - first!).toBe(58)
    expect(third! - second!).toBe(58)
    expect(pathFor(graph.routes[0]!)).toContain(`H ${dimensions.rowRight}`)
  })

  it("keeps a second route outside the expanded station's row block when endpoints are in order", () => {
    const edges = [watch("1", "A", "X"), watch("2", "A", "X"), watch("3", "A", "X"), watch("4", "B", "Y")]
    for (const selection of [{ kind: "session", id: "A" }, { kind: "connector", id: "X" }] as const) {
      const graph = layout([station("A"), station("B")], [station("X"), station("Y")], edges, selection)
      const [ordinary, ...expanded] = graph.routes
      expect(expanded).toHaveLength(3)
      for (const route of expanded) {
        expect(ordinary!.lane!).toBeGreaterThan(route.row!)
        expect(crossings(ordinary!, route)).toEqual([])
      }
    }
  })

  it("keeps a station with a long expansion reachable from the first watch", () => {
    const watches = Array.from({ length: 20 }, (_, index) => watch(String(index), "A", "X"))
    const graph = layout([station("A")], [station("X")], watches, { kind: "session", id: "A" })
    expect(graph.height).toBeGreaterThan(660)
    expect(graph.sessions[0]!.y - graph.routes[0]!.row!).toBeLessThan(100)
  })

  it("keeps paint order and route details stable when a poll reorders subscriptions", () => {
    const sessions = [station("A"), station("B")]
    const connectors = [station("X"), station("Y")]
    const edges = [watch("1", "A", "X"), watch("2", "B", "X"), watch("3", "A", "Y"), watch("4", "A", "X")]
    expect(layout(sessions, connectors, edges, null)).toEqual(layout(sessions, connectors, [...edges].reverse(), null))
  })

  it("keeps the first connector control top-aligned when an expanded harness creates a tall port bar", () => {
    const members = Array.from({ length: 240 }, (_, i) => station(`Session ${i}`))
    const group = { id: "T3", members }
    const graph = layout([station(group.id)], [station("A")], members.map(({ id }) => watch(id, id, "A")), null, group)
    expect(graph.height).toBeGreaterThan(660)
    expect(graph.sessions[0]?.y).toBe(35)
    expect(graph.connectors[0]).toMatchObject({ y: 35, labelOffset: 0 })
    expect(graph.routes.map(({ to }) => to)).toEqual(members.map((_, i) => 22 + i * 6))
  })

  it("puts the disclosed harness members at the group's rank instead of sorting them among other sessions", () => {
    const nodes = [station("Outside"), station("T3")]
    const connector = [station("A")]
    const watches = [watch("solo", "Outside", "A"), watch("a", "One", "A"), watch("b", "Two", "A")]
    const group = { id: "T3", members: [station("One"), station("Two")] }
    const graph = layout(nodes, connector, watches, null, group)
    expect(graph.sessions.map(({ id }) => id)).toEqual(["T3", "One", "Two", "Outside"])
  })

  it("keeps connector order while a harness discloses more tracks", () => {
    const members = [station("One"), station("Two"), station("Three")]
    const group = { id: "T3", members }
    const nodes = [station(group.id), station("Solo"), station("Other")]
    const connectors = [station("A"), station("Z")]
    const solo = [watch("solo", "Solo", "Z"), watch("other", "Other", "Z")]
    const collapsed = layout(nodes, connectors, [...solo, ...members.map(({ id }) => watch(id, group.id, "A"))], null)
    const expanded = layout(nodes, connectors, [...solo, ...members.map(({ id }) => watch(id, id, "A"))], null, group)
    expect(collapsed.connectors.map(({ id }) => id)).toEqual(["Z", "A"])
    expect(expanded.connectors.map(({ id }) => id)).toEqual(["Z", "A"])
  })

  it("uses a 45-degree diagonal and a vertical lane for steep routes with level approaches", () => {
    for (const to of [80, 680, 15]) {
      const path = segment({ x1: 68, x2: 421, y1: 35, y2: to })
      const commands = [...path.matchAll(/([MHVL]) ([\d.]+)(?: ([\d.]+))?/g)]
      const directionChanges: Array<string> = []
      let x = 68
      let y = 35
      for (const [, command, first, second] of commands.slice(1)) {
        const nextX = command === "V" ? x : Number(first)
        const nextY = command === "H" ? y : Number(second ?? first)
        expect(nextX).toBeGreaterThanOrEqual(x)
        if (command === "L") expect(Math.abs(nextX - x)).toBeCloseTo(Math.abs(nextY - y), 6)
        directionChanges.push(command!)
        x = nextX
        y = nextY
      }
      expect(directionChanges).toEqual(to === 680 ? ["H", "L", "V", "L", "H"] : ["H", "L", "H"])
      expect([x, y]).toEqual([421, to])
    }
  })

  it("leaves a gap only where routes actually cross", () => {
    const routes = layout([station("one"), station("two")], [station("A"), station("B")], [
      watch("1", "one", "A"), watch("2", "two", "B")
    ], null).routes
    const [a, b] = routes
    expect(crossings(a!, b!)).toEqual([])
    const [gap] = crossings({ ...a!, from: 30, to: 130 }, { ...b!, from: 130, to: 30 })
    expect(gap?.x).toBeGreaterThan(dimensions.left)
    expect(gap?.x).toBeLessThan(dimensions.right)
    expect(gap?.y).toBeGreaterThan(30)
    expect(gap?.y).toBeLessThan(130)
  })

  it("crosses a route it must cross instead of sharing its diagonal", () => {
    const graph = layout(
      [{ ...station("T3"), extra: 75 }, station("TW"), station("Pull-only", true)],
      ["slack", "jira", "github-pr", "teams", "github-repo"].map((id) => station(id)),
      [
        watch("a", "T3", "slack"), watch("b", "T3", "jira", 3), watch("c", "T3", "github-pr", 4),
        watch("d", "T3", "teams"), watch("e", "T3", "github-repo"),
        watch("f", "TW", "slack"), watch("g", "TW", "jira"), watch("h", "Pull-only", "slack", 1)
      ],
      null
    )
    const tracks = graph.routes.map((route) => ({ id: route.id, pieces: pieces(pathFor(route)) }))
    const shared = tracks.flatMap((a, i) => tracks.slice(i + 1).flatMap((b) =>
      a.pieces.flatMap((p) => b.pieces.filter((q) =>
        p.slope === q.slope && Math.abs(p.offset - q.offset) < 2 && Math.min(p.hi, q.hi) > Math.max(p.lo, q.lo)
      ).map(() => [a.id, b.id]))
    ))
    expect(shared).toEqual([])
  })
})
