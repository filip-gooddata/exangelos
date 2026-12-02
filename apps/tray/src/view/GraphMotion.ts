import { motionDuration, motionEasing } from "./ScreenMotion.ts"

type Point = readonly [number, number]
interface Geometry {
  readonly shape: string
  readonly points: ReadonlyArray<Point>
}

const samples = 32

const sample = (path: SVGPathElement): ReadonlyArray<Point> => {
  const length = path.getTotalLength()
  return Array.from({ length: samples + 1 }, (_, index) => {
    const { x, y } = path.getPointAtLength(length * index / samples)
    return [x, y]
  })
}

const interpolate = (from: ReadonlyArray<Point>, to: ReadonlyArray<Point>, progress: number): string =>
  "M" + to.map(([x, y], index) => {
    const [oldX, oldY] = from[index]!
    return `${oldX + (x - oldX) * progress} ${oldY + (y - oldY) * progress}`
  }).join("L")

/** Measure the rendered geometry after each Foldkit patch, then morph surviving watch routes. */
export const connectGraphMotion = (root: HTMLElement): (() => void) => {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)")
  let previous = new Map<string, Geometry>()
  let frame = 0
  let timeline: Animation | undefined
  let moving: ReadonlyArray<{ path: SVGPathElement; shape: string; from: ReadonlyArray<Point>; to: ReadonlyArray<Point> }> = []
  const reset = () => {
    cancelAnimationFrame(frame)
    timeline?.cancel()
    timeline = undefined
    for (const { path, shape } of moving) {
      if (path.dataset.graphShape === shape) path.setAttribute("d", shape)
      path.style.removeProperty("mask")
    }
    moving = []
  }
  const observer = new MutationObserver(() => {
    const paths = [...root.querySelectorAll<SVGPathElement>(".graph-route[data-graph-shape]")]
    if (motion.matches) {
      reset()
      previous.clear()
      return
    }
    const clip = root.querySelector(".home-body")?.getBoundingClientRect()
    const next = new Map<string, Geometry>()
    const transitions = paths.flatMap((path) => {
      const watches = JSON.parse(path.dataset.graphWatches ?? "[]") as ReadonlyArray<string>
      const shape = path.dataset.graphShape!
      const bounds = path.getBoundingClientRect()
      if (clip && (bounds.bottom < clip.top || bounds.top > clip.bottom)) return []
      const exact = watches.map((watch) => previous.get(watch)).find((old) => old?.shape === shape)
      const points = exact?.points ?? sample(path)
      for (const watch of watches) next.set(watch, { shape, points })
      if (exact) return []
      const old = watches.map((watch) => previous.get(watch)).find((item) => item !== undefined)
      return old ? [{ path, shape, from: old.points, to: points }] : []
    })
    previous = next
    if (transitions.length === 0) return
    reset()
    moving = transitions
    for (const transition of moving) transition.path.style.mask = "none"
    const animation = root.animate([], { duration: motionDuration, easing: motionEasing, fill: "both" })
    timeline = animation
    const draw = () => {
      const progress = animation.effect?.getComputedTiming().progress ?? 0
      if (progress === 1 || motion.matches) { reset(); return }
      for (const { path, from, to } of moving) path.setAttribute("d", interpolate(from, to, progress))
      frame = requestAnimationFrame(draw)
    }
    draw()
  })
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-graph-shape"] })
  return () => { observer.disconnect(); reset() }
}
