import type { Screen } from "./Model.ts"

export const screenMotionSettled = "tray-screen-motion-settled"

const duration = 300
const timing = "cubic-bezier(.32, .72, 0, 1)"

type Handoff = { readonly selector: string; readonly from: DOMRect }

const watchMarker = (id: string) => `#${CSS.escape(`graph-watch-${encodeURIComponent(id)}`)} .graph-watch-marker`
const detailMarker = "#detail-route-station"

/** Capture a watch marker before Foldkit replaces it and move its counterpart after focus and scroll settle. */
export const connectScreenMotion = (root: HTMLElement) => {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
  let handoff: Handoff | undefined
  let animations: ReadonlyArray<Animation> = []

  const reset = () => {
    for (const animation of animations) animation.cancel()
    animations = []
    handoff = undefined
  }

  const prepare = (from: Screen, to: Screen) => {
    reset()
    if (reduced.matches) return
    const pair: readonly [string, string] | undefined = from._tag === "Main" && to._tag === "Subscription"
      ? [watchMarker(to.id), detailMarker]
      : from._tag === "Subscription" && to._tag === "Main"
      ? [detailMarker, watchMarker(from.id)]
      : undefined
    if (pair === undefined) return
    const [source, selector] = pair
    const marker = root.querySelector(source)
    if (marker) handoff = { selector, from: marker.getBoundingClientRect() }
  }

  const animate = () => {
    const route = handoff
    handoff = undefined
    if (reduced.matches) return
    const panel = root.querySelector(".panel")
    if (!panel?.animate) return
    const fade = panel.animate(
      [{ opacity: 0.28 }, { opacity: 1 }],
      { duration, easing: timing }
    )
    const moving = route && root.querySelector(route.selector)
    if (!route || !moving) {
      animations = [fade]
      return
    }
    const to = moving.getBoundingClientRect()
    const { from } = route
    if (to.width === 0 || from.width === 0) {
      animations = [fade]
      return
    }
    const dx = from.left + from.width / 2 - to.left - to.width / 2
    const dy = from.top + from.height / 2 - to.top - to.height / 2
    const station = moving.animate([
      { transform: `translate(${dx}px, ${dy}px) scale(${from.width / to.width})` },
      { transform: "none" }
    ], { duration, easing: timing })
    const measureAfterMotion = () => root.dispatchEvent(new Event(screenMotionSettled))
    station.addEventListener("finish", measureAfterMotion, { once: true })
    station.addEventListener("cancel", measureAfterMotion, { once: true })
    animations = [fade, station]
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
