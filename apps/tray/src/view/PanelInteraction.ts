const focused = (root: HTMLElement): HTMLElement | null =>
  document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : null

const selectDigest = (element: HTMLElement) => {
  const selection = document.getSelection()
  if (selection === null) return
  const range = document.createRange()
  range.selectNodeContents(element)
  selection.removeAllRanges()
  selection.addRange(range)
}

const viewState = (root: HTMLElement) => {
  const panel = root.querySelector<HTMLElement>(".panel")
  return {
    screen: panel?.dataset.screen,
    connector: panel?.dataset.connector,
    importing: panel?.dataset.import,
    confirming: panel?.dataset.confirm,
    retargeting: panel?.dataset.retarget
  }
}

/** Focus follows a deliberate navigation or inline action and survives keyed graph reordering. */
export const connectPanelInteraction = (root: HTMLElement, onNavigation: () => void): (() => void) => {
  const find = (id: string) => {
    const element = document.getElementById(id)
    return element && root.contains(element) ? element : null
  }
  let previous = viewState(root)
  let focusId: string | null = null
  let focusHarness: string | undefined
  let homeFocus: string | null = null
  let confirmFocus: string | null = null
  let cueObserver: IntersectionObserver | undefined
  let cueScroll: HTMLElement | null = null
  const subscriptions = new Map<HTMLElement, HTMLAnchorElement>()
  const reveal = (element: HTMLElement | null) => {
    if (element === null) return
    element.focus({ preventScroll: true })
    element.scrollIntoView({ block: "nearest", behavior: "instant" })
  }
  const revealExpansion = (control: HTMLElement) => {
    const scroller = root.querySelector<HTMLElement>(".home-body")
    const first = scroller?.querySelector(".graph-watch")
    if (!scroller || !first) {
      reveal(control)
      return
    }
    const station = control.closest(".graph-node") ?? control
    const a = station.getBoundingClientRect()
    const b = first.getBoundingClientRect()
    const origin = scroller.getBoundingClientRect().top + scroller.clientTop - scroller.scrollTop
    const earliest = Math.ceil(Math.max(a.bottom, b.bottom) - origin - scroller.clientHeight)
    const latest = Math.floor(Math.min(a.top, b.top) - origin)
    if (earliest > latest) {
      reveal(control)
      return
    }
    control.focus({ preventScroll: true })
    scroller.scrollTop = Math.max(earliest, Math.min(latest, scroller.scrollTop))
  }
  const checkCues = () => {
    const scroll = root.querySelector<HTMLElement>(".home-body")
    if (scroll !== cueScroll) {
      cueObserver?.disconnect()
      subscriptions.clear()
      cueScroll = scroll
      cueObserver = scroll === null ? undefined : new IntersectionObserver((changes) => {
        for (const { target, isIntersecting, intersectionRatio } of changes) {
          const cue = subscriptions.get(target as HTMLElement)
          if (cue && document.activeElement !== cue) cue.hidden = isIntersecting && intersectionRatio >= 0.99
        }
      }, { root: scroll, threshold: [0, 0.99, 1] })
    }
    const next = new Map<HTMLElement, HTMLAnchorElement>()
    for (const cue of root.querySelectorAll<HTMLAnchorElement>(".graph-retry-cue[aria-controls]")) {
      const target = find(cue.getAttribute("aria-controls") ?? "")
      if (target !== null) next.set(target, cue)
    }
    for (const target of subscriptions.keys()) {
      if (!next.has(target)) {
        cueObserver?.unobserve(target)
        subscriptions.delete(target)
      }
    }
    for (const [target, cue] of next) {
      if (subscriptions.get(target) === cue) continue
      cueObserver?.unobserve(target)
      subscriptions.set(target, cue)
      cueObserver?.observe(target)
    }
  }
  const observer = new MutationObserver(() => {
    const next = viewState(root)
    let target: HTMLElement | null = null
    let keepScroll = false
    const navigated = previous.screen !== undefined && next.screen !== previous.screen
    if (navigated) {
      if (previous.screen === "Main") homeFocus = focusId
      if (next.screen === "Main") target = find(homeFocus ?? "") ?? find("tray-connectors-button")
      else if (previous.screen === "Connector" && next.screen === "Connectors") {
        target = find(`connector-row-${previous.connector}`) ?? find("connector-import-open")
      } else {
        root.querySelector<HTMLElement>(".body")?.scrollTo(0, 0)
        target = root.querySelector<HTMLElement>(".back")
      }
    } else if (next.screen === "Connectors" && next.importing !== previous.importing) {
      target = find(next.importing ? "import-location" : "connector-import-open")
    } else if (next.retargeting !== previous.retargeting) {
      target = next.retargeting
        ? root.querySelector<HTMLElement>("#detail-retarget button")
        : find("detail-retarget-button")
    } else if (next.confirming !== previous.confirming) {
      if (next.confirming) {
        confirmFocus = focusId
        target = find("connector-confirm-keep") ?? root.querySelector<HTMLElement>("[data-confirm-keep]")
      } else {
        target = find(confirmFocus ?? "")
        confirmFocus = null
      }
    } else if (focusId && document.activeElement === document.body) {
      target = find(focusId)
      keepScroll = target !== null
      if (target === null && focusId.startsWith("graph-")) {
        const related = focusHarness === undefined ? null
          : root.querySelector<HTMLElement>(`.graph-station-button[data-graph-harness="${CSS.escape(focusHarness)}"]`)
        target = related ?? root.querySelector<HTMLElement>(".graph-station-button") ?? find("tray-connectors-button")
      }
    }
    previous = next
    if (target !== null && target !== focused(root)) {
      if (keepScroll) target.focus({ preventScroll: true })
      else reveal(target)
    }
    if (navigated) onNavigation()
    checkCues()
  })
  observer.observe(root, {
    attributes: true,
    attributeFilter: ["data-screen", "data-import", "data-confirm", "data-retarget", "aria-controls"],
    childList: true,
    subtree: true
  })

  const rememberControl = (element: HTMLElement) => {
    focusId = element.id || null
    focusHarness = element.dataset.graphHarness
  }
  const remember = (event: Event) => {
    if (event.target instanceof HTMLElement) {
      if (root.contains(event.target)) rememberControl(event.target)
      else {
        focusId = null
        focusHarness = undefined
      }
    }
  }
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>("button[id]")
    if (button) rememberControl(button)
    const digest = event.target.closest<HTMLElement>(".connector-digest-full")
    if (digest) selectDigest(digest)
    const link = event.target.closest<HTMLAnchorElement>(".graph-crumb, .graph-retry-cue")
    if (link === null) return
    event.preventDefault()
    const target = find(decodeURIComponent(link.hash.slice(1)))
    if (target && link.classList.contains("graph-crumb") && !target.closest(".graph-harness-group")) revealExpansion(target)
    else reveal(target)
  }
  const onKey = (event: KeyboardEvent) => {
    if (!(event.target instanceof HTMLElement)) return
    if (event.key === "Enter" && event.target.matches(".connector-digest-full")) {
      event.preventDefault()
      selectDigest(event.target)
    }
  }
  document.addEventListener("focusin", remember)
  root.addEventListener("click", onClick)
  root.addEventListener("keydown", onKey)
  return () => {
    observer.disconnect()
    cueObserver?.disconnect()
    document.removeEventListener("focusin", remember)
    root.removeEventListener("click", onClick)
    root.removeEventListener("keydown", onKey)
  }
}
