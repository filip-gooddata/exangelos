import type { Screen } from "./Model.ts"

export const screenFadeSizingAttribute = "data-tray-screen-fade"

export const motionDuration = 300
export const motionEasing = "cubic-bezier(.32, .72, 0, 1)"
const fadeTiming = { duration: motionDuration, fill: "both" } as const
const travelTiming = { ...fadeTiming, easing: motionEasing } as const

const watchMarker = (id: string) => `#${CSS.escape(`graph-watch-${encodeURIComponent(id)}`)} .graph-watch-marker`
const detailMarker = "#detail-route-station"

interface Departure {
  readonly visual: HTMLElement
  readonly scrollTop: number
  readonly fromShift: number
  readonly toShift: number
  readonly fadeStops: readonly [number, number, number]
  readonly marker?: { readonly selector: string; readonly from: DOMRect }
}

const setLayer = (element: HTMLElement, bounds: DOMRect, zIndex: string) => {
  element.inert = true
  element.setAttribute("aria-hidden", "true")
  Object.assign(element.style, {
    position: "fixed",
    left: `${bounds.left}px`,
    top: `${bounds.top}px`,
    width: `${bounds.width}px`,
    height: `${bounds.height}px`,
    maxHeight: "none",
    margin: "0",
    pointerEvents: "none",
    zIndex
  })
}

const centerOf = ({ left, top, width, height }: DOMRect) => ({
  x: left + width / 2,
  y: top + height / 2,
  width
})

/** Retarget from the current position when resizing or scrolling moves the live station. */
const followMarker = (travelling: HTMLElement, from: DOMRect, initialTarget: DOMRect, target: HTMLElement, timeline: Animation) => {
  const origin = centerOf(from)
  const base = centerOf(initialTarget)
  let current = origin
  let lastProgress = 0
  let frame = 0
  const move = () => {
    const bounds = target.getBoundingClientRect()
    if (!target.isConnected || bounds.width === 0) {
      travelling.remove()
      return
    }
    const progress = timeline.effect?.getComputedTiming().progress ?? 0
    if (progress < lastProgress) {
      current = origin
      lastProgress = 0
    }
    const destination = centerOf(bounds)
    const advance = lastProgress === 1 ? 1 : (progress - lastProgress) / (1 - lastProgress)
    current = {
      x: current.x + (destination.x - current.x) * advance,
      y: current.y + (destination.y - current.y) * advance,
      width: current.width + (destination.width - current.width) * advance
    }
    travelling.style.transform = `translate(${current.x - base.x}px, ${current.y - base.y}px) scale(${current.width / base.width})`
    lastProgress = progress
    if (progress < 1) frame = requestAnimationFrame(move)
  }
  move()
  return () => cancelAnimationFrame(frame)
}

/** Retain only the departing visual. The live view keeps its controls and focus throughout the handoff. */
export const connectScreenMotion = (root: HTMLElement) => {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
  let pending: Departure | undefined
  let dispose: (() => void) | undefined
  const reset = () => {
    pending = undefined
    dispose?.()
    dispose = undefined
  }

  const prepare = (from: Screen, to: Screen) => {
    reset()
    if (reduced.matches) return
    const toHome = to._tag === "Main"
    const other = toHome ? from : to
    if ((!toHome && from._tag !== "Main") || (other._tag !== "Settings" && other._tag !== "Subscription")) return
    const panel = root.querySelector<HTMLElement>(".panel")
    if (!panel?.animate) return
    const visual = panel.cloneNode(true) as HTMLElement
    const graph = other._tag === "Subscription" ? watchMarker(other.id) : undefined
    const sourceSelector = graph && (toHome ? detailMarker : graph)
    const source = sourceSelector ? panel.querySelector(sourceSelector) : null
    const visualMarker = sourceSelector ? visual.querySelector<HTMLElement>(sourceSelector) : null
    if (visualMarker) visualMarker.style.visibility = "hidden"
    visual.removeAttribute("data-screen")
    visual.dataset.transitionOutgoing = ""
    // Retain SVG mask IDs for the old graph's tracks. The destination has no graph.
    for (const element of visual.querySelectorAll("[id]:not(mask)")) element.removeAttribute("id")
    setLayer(visual, panel.getBoundingClientRect(), "2")
    const settings = other._tag === "Settings"
    pending = {
      visual,
      scrollTop: panel.querySelector(".body")?.scrollTop ?? 0,
      fromShift: toHome ? (settings ? 38 : 18) : (settings ? -38 : -16),
      toShift: toHome ? (settings ? -66 : -16) : (settings ? 66 : 18),
      fadeStops: settings ? [.26, .20, .52] : [.24, .22, .65],
      ...(source && graph ? { marker: { selector: toHome ? graph : detailMarker, from: source.getBoundingClientRect() } } : {})
    }
  }

  const animate = () => {
    const departure = pending
    pending = undefined
    const panel = root.querySelector<HTMLElement>(".panel")
    if (!departure || !panel || reduced.matches) return

    const { visual, scrollTop, fromShift, toShift, marker, fadeStops: [oldEnd, enterStart, enterEnd] } = departure
    const target = marker && panel.querySelector<HTMLElement>(marker.selector)
    const to = target?.getBoundingClientRect()
    root.setAttribute(screenFadeSizingAttribute, "")
    root.after(visual)
    const oldBody = visual.querySelector<HTMLElement>(".body")
    if (oldBody) oldBody.scrollTop = scrollTop
    const animations = [
      visual.animate([{ opacity: 1 }, { opacity: 0, offset: oldEnd }, { opacity: 0 }], fadeTiming),
      visual.animate([{ transform: "none" }, { transform: `translateX(${fromShift}px)` }], travelTiming),
      panel.animate([{ opacity: 0 }, { opacity: 0, offset: enterStart }, { opacity: 1, offset: enterEnd }, { opacity: 1 }], fadeTiming),
      panel.animate([{ transform: `translateX(${toShift}px)` }, { transform: "none" }], travelTiming)
    ]
    let travelling: HTMLSpanElement | undefined
    let originalVisibility = ""
    let stopFollowing: (() => void) | undefined
    if (target && marker && marker.from.width > 0 && to && to.width > 0) {
      const { from } = marker
      const css = getComputedStyle(target)
      travelling = document.createElement("span")
      travelling.dataset.transitionMarker = target.id === "detail-route-station" ? "detail" : "graph"
      Object.assign(travelling.style, {
        border: css.border,
        borderRadius: css.borderRadius,
        background: css.background,
        boxSizing: "border-box"
      })
      setLayer(travelling, to, "3")
      originalVisibility = target.style.visibility
      target.style.visibility = "hidden"
      root.after(travelling)
      stopFollowing = followMarker(travelling, from, to, target, animations[3]!)
    }

    const cleanup = () => {
      stopFollowing?.()
      for (const animation of animations) animation.cancel()
      visual.remove()
      root.removeAttribute(screenFadeSizingAttribute)
      travelling?.remove()
      if (target) target.style.visibility = originalVisibility
      if (dispose === cleanup) dispose = undefined
    }
    dispose = cleanup
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (dispose === cleanup) cleanup()
    })
  }

  reduced.addEventListener("change", reset)
  return {
    prepare,
    animate,
    disconnect: () => {
      reduced.removeEventListener("change", reset)
      reset()
    }
  }
}
