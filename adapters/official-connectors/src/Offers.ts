import { Option } from "effect"
import type { OfficialConnectorSource } from "@exangelos/application"
import { Version } from "@exangelos/domain"
import type * as Catalog from "./Catalog.ts"

const listed = (payload: Catalog.Payload, protocols: ReadonlyArray<number>): ReadonlyArray<OfficialConnectorSource.Official> =>
  payload.connectors
    .filter((entry) => protocols.includes(entry.protocol))
    .map((entry) => ({
      name: entry.name,
      version: entry.version,
      digest: entry.digest,
      archive: { base: payload.base, file: entry.file }
    }))

export const merge = (
  bundled: ReadonlyArray<OfficialConnectorSource.Official>,
  list: Option.Option<Catalog.Payload>,
  protocols: ReadonlyArray<number>
): ReadonlyArray<OfficialConnectorSource.Official> => {
  const entries = Option.match(list, { onNone: () => [], onSome: (payload) => listed(payload, protocols) })
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const replaced = bundled.map((official) => {
    const entry = byName.get(official.name)
    return entry !== undefined && Version.isNewer(entry.version, official.version) ? entry : official
  })
  const built = new Set(bundled.map((official) => official.name))
  return [...replaced, ...entries.filter((entry) => !built.has(entry.name))]
}
