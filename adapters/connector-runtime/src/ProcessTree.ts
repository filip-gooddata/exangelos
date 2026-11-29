import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import * as Fs from "node:fs/promises"
import { join } from "node:path"
import { Data, Duration, Effect, Schema } from "effect"

/**
 * The environment variable that marks every process a connector runs. Its children inherit it, so a helper still
 * carries it after its parent exits and it is reparented, which its parent pid no longer shows.
 *
 * Limits, accepted as defence in depth behind connectors whose helpers exit with them: macOS hides the environment of
 * a platform binary such as /bin/sh, so one reparented before any scan sees it escapes; a process seen before is known
 * by pid and start time to the second, so a pid reused within that second could be signalled; and a signal goes to a
 * bare pid, which may change hands between a scan and the signal that follows it.
 */
export const markerVariable = "EXANGELOS_CONNECTOR_RUN"

/** A new marker, unique to one connector process. */
export const makeMarker = (): string => randomUUID()

export class ProcessListFailed extends Data.TaggedError("ProcessListFailed")<{ readonly reason: string }> {}

interface Row {
  readonly pid: number
  readonly ppid: number
  /** When it started, in UTC, which tells it apart from a later process that reuses its pid. */
  readonly started: string
  /** The command and, for a process of this user, its environment. */
  readonly text: string
}

const rowStart = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s(.*)$/

// macOS prints the environment after the command with -E; procps does with the BSD option e.
const psArgs = process.platform === "darwin"
  ? ["-A", "-E", "-ww", "-o", "pid=,ppid=,stat=,lstart=,command="]
  : ["axeww", "-o", "pid=,ppid=,stat=,lstart=,args="]

/** Every live process; zombies are left out since no signal reaches them. */
const table = Effect.callback<ReadonlyArray<Row>, ProcessListFailed>((resume) => {
  execFile("ps", psArgs, { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => {
    if (error) {
      resume(Effect.fail(new ProcessListFailed({ reason: error.message })))
      return
    }
    const rows: Array<Row & { stat: string }> = []
    for (const line of stdout.split("\n")) {
      const match = rowStart.exec(line)
      if (match) {
        rows.push({ pid: Number(match[1]), ppid: Number(match[2]), stat: match[3]!, started: match[4]!, text: match[5]! })
      }
      // A value with a newline in someone's environment continues the line before.
      else if (rows.length > 0) rows[rows.length - 1] = { ...rows[rows.length - 1]!, text: `${rows.at(-1)!.text}\n${line}` }
    }
    resume(Effect.succeed(rows.filter((row) => !row.stat.startsWith("Z"))))
  })
})

const identity = (row: Row) => `${row.pid} ${row.started}`

/**
 * The processes that carry the marker, those found before (which may have been reparented since, and whose
 * environment macOS hides for a platform binary such as /bin/sh), and every descendant of one.
 */
const members = (rows: ReadonlyArray<Row>, marker: string, exclude: ReadonlySet<number>, seen: Set<string>) => {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const tag = new RegExp(`(^|\\s)${markerVariable}=${escaped}(\\s|$)`)
  const found = rows.filter((row) => row.pid !== process.pid && (tag.test(row.text) || seen.has(identity(row))))
  const pids = new Set(found.map((row) => row.pid))
  for (let i = 0; i < found.length; i++) {
    for (const row of rows) {
      if (row.ppid === found[i]!.pid && !pids.has(row.pid)) {
        pids.add(row.pid)
        found.push(row)
      }
    }
  }
  for (const row of found) seen.add(identity(row))
  return found.filter((row) => !exclude.has(row.pid))
}

const signal = (pids: Iterable<number>, name: NodeJS.Signals) =>
  Effect.sync(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, name)
      } catch {
        // It exited since the last listing.
      }
    }
  })

const pollInterval = Duration.millis(200)

/**
 * Stops every process that carries the marker, and their descendants: SIGTERM first, also to one that appears while
 * they stop, then SIGKILL to all still running after the grace period. Pids in `exclude` are left to their owner.
 * Fails when the processes cannot be listed, so a caller does not mistake that for their absence.
 */
export const terminate = Effect.fnUntraced(function*(
  marker: string,
  grace: Duration.Input,
  exclude: ReadonlySet<number> = new Set()
) {
  const termed = new Set<number>()
  const seen = new Set<string>()
  const deadline = Date.now() + Duration.toMillis(Duration.fromInputUnsafe(grace))
  while (true) {
    const running = members(yield* table, marker, exclude, seen)
    if (running.length === 0) return
    if (Date.now() >= deadline) break
    yield* signal(running.map((row) => row.pid).filter((pid) => !termed.has(pid)), "SIGTERM")
    for (const row of running) termed.add(row.pid)
    yield* Effect.sleep(pollInterval)
  }
  for (let round = 0; round < 10; round++) {
    const running = members(yield* table, marker, exclude, seen)
    if (running.length === 0) return
    yield* signal(running.map((row) => row.pid), "SIGKILL")
    yield* Effect.sleep(pollInterval)
  }
  return yield* new ProcessListFailed({ reason: "Processes kept running after SIGKILL" })
})

const Record = Schema.fromJsonString(Schema.Struct({ connector: Schema.String, marker: Schema.String }))

/**
 * Files in a directory, one for each connector process the daemon runs, so a daemon that starts after one that could
 * not clean up (killed by SIGKILL, say) can stop what the earlier one left running.
 */
export const records = (directory: string) => {
  const file = (marker: string) => join(directory, `${marker}.json`)
  return {
    add: (connector: string, marker: string) =>
      Effect.tryPromise(async () => {
        await Fs.mkdir(directory, { recursive: true })
        await Fs.writeFile(file(marker), JSON.stringify({ connector, marker }))
      }).pipe(Effect.catch((error) => Effect.logWarning("Could not record the connector process", error))),
    remove: (marker: string) => Effect.promise(() => Fs.rm(file(marker), { force: true })),
    /** Stops what each record marks, forgetting a record only once nothing it marks still runs. */
    stopLeftovers: (grace: Duration.Input) =>
      Effect.gen(function*() {
        const names = yield* Effect.promise(() => Fs.readdir(directory).catch((): Array<string> => []))
        for (const name of names) {
          const path = join(directory, name)
          const text = yield* Effect.promise(() => Fs.readFile(path, "utf8").catch(() => ""))
          const record = Schema.decodeOption(Record)(text)
          if (record._tag === "None") {
            yield* Effect.promise(() => Fs.rm(path, { force: true }))
            continue
          }
          const { connector, marker } = record.value
          yield* terminate(marker, grace).pipe(
            Effect.andThen(Effect.promise(() => Fs.rm(path, { force: true }))),
            Effect.catch((error) =>
              Effect.logWarning(`Could not stop the processes connector ${connector} left running: ${error.reason}`)
            )
          )
        }
      })
  }
}
