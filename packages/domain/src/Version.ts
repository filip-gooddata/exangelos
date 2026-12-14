import { Option } from "effect"

interface Parsed {
  readonly numbers: readonly [number, number, number]
  readonly prerelease: ReadonlyArray<string>
}

const pattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

const parse = (version: string): Option.Option<Parsed> => {
  const match = pattern.exec(version)
  if (match === null) return Option.none()
  return Option.some({
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split(".")
  })
}

export const isSemver = (version: string): boolean => Option.isSome(parse(version))

const compareIdentifiers = (a: string, b: string): number => {
  const numeric = (identifier: string) => /^\d+$/.test(identifier)
  if (numeric(a) && numeric(b)) return Math.sign(Number(a) - Number(b))
  if (numeric(a)) return -1
  if (numeric(b)) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

const comparePrerelease = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compareIdentifiers(a[index]!, b[index]!)
    if (order !== 0) return order
  }
  return Math.sign(a.length - b.length)
}

export const compare = (a: string, b: string): Option.Option<-1 | 0 | 1> =>
  Option.flatMap(parse(a), (left) =>
    Option.map(parse(b), (right) => {
      for (let index = 0; index < 3; index++) {
        const order = Math.sign(left.numbers[index]! - right.numbers[index]!)
        if (order !== 0) return order as -1 | 1
      }
      return comparePrerelease(left.prerelease, right.prerelease) as -1 | 0 | 1
    }))

export const isNewer = (candidate: string, than: string): boolean => Option.contains(compare(candidate, than), 1)
