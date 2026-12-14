import { Effect, Option } from "effect"
import { type Connector, ConnectorRules, Version } from "@exangelos/domain"
import { OfficialConnectorSource } from "../ports/OfficialConnectorSource.ts"
import { ConnectorRepository } from "../ports/ConnectorRepository.ts"

export const listConnectorAlerts = Effect.gen(function*() {
  const { connectors: offered } = yield* OfficialConnectorSource.use((source) => source.offered(false))
  const connectors = yield* ConnectorRepository.use((repository) => repository.list)
  const checksum = (connector: Connector.Connector) =>
    Option.map(Option.fromNullishOr(offered.find((official) => official.name === connector.name)), (official) =>
      Version.isNewer(connector.version, official.version) ? connector.digest : official.digest)
  return connectors.flatMap((connector) => Option.toArray(ConnectorRules.trustAlert(connector, checksum(connector))))
})
