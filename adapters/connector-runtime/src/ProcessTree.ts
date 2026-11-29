import { execFile } from "node:child_process"
import * as Fs from "node:fs/promises"
import { join } from "node:path"
import { Duration, Effect, Schema } from "effect"

/** A running process, told apart from a later one that reuses its pid by the time it started. */
export const Identity = Schema.Struct({ pid: Schema.Int, started: Schema.String })
export type Identity = typeof Identity.Type

interface Row extends Identity {
  readonly ppid: number
}

const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/

/** Every live process; zombies are left out since no signal reaches them. Empty, with a warning, when `ps` fails. */
const table = Effect.callback<ReadonlyArray<Row>>((resume) => {
  execFile(
    "ps",
    ["-A", "-o", "pid=,ppid=,stat=,lstart="],
    { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout) => {
      if (error) {
        resume(Effect.as(Effect.logWarning(`Could not list processes: ${error.message}`), []))
        return
      }
      const rows: Array<Row> = []
      for (const line of stdout.split("\n")) {
        const match = row.exec(line)
        if (match && !match[3]!.startsWith("Z")) {
          rows.push({ pid: Number(match[1]), ppid: Number(match[2]), started: match[4]! })
        }
      }
      resume(Effect.succeed(rows))
    }
  )
})

const isSame = (a: Identity, b: Identity) => a.pid === b.pid && a.started === b.started

const living = (rows: ReadonlyArray<Row>, processes: ReadonlyArray<Identity>) =>
  processes.filter((process) => rows.some((row) => isSame(row, process)))

/** The identity of a running process, if it still runs. */
export const identify = (pid: number) => Effect.map(table, (rows) => rows.find((row) => row.pid === pid))

/** The process and every descendant it has now, or nothing once the process has gone. */
export const tree = (root: Identity) =>
  Effect.map(table, (rows) => {
    if (!rows.some((row) => isSame(row, root))) return []
    const found: Array<Identity> = [root]
    for (let i = 0; i < found.length; i++) {
      for (const row of rows) if (row.ppid === found[i]!.pid) found.push(row)
    }
    return found
  })

const signal = (processes: ReadonlyArray<Identity>, name: NodeJS.Signals) =>
  Effect.sync(() => {
    for (const { pid } of processes) {
      try {
        process.kill(pid, name)
      } catch {
        // It exited since the last listing.
      }
    }
  })

/**
 * Sends SIGTERM to the processes and SIGKILL to those still running after the grace period. A signal goes only to a
 * pid that still runs with the start time it was found with, so a reused pid is left alone.
 */
export const terminate = Effect.fnUntraced(function*(processes: ReadonlyArray<Identity>, grace: Duration.Input) {
  let running = living(yield* table, processes)
  if (running.length === 0) return
  yield* signal(running, "SIGTERM")
  const deadline = Date.now() + Duration.toMillis(Duration.fromInputUnsafe(grace))
  while (running.length > 0 && Date.now() < deadline) {
    yield* Effect.sleep("100 millis")
    running = living(yield* table, running)
  }
  yield* signal(running, "SIGKILL")
})

const Record = Schema.fromJsonString(Schema.Struct({ connector: Schema.String, process: Identity }))

/**
 * Files in a directory, one for each connector process the daemon runs, so a daemon that starts after one that could
 * not clean up (killed by SIGKILL, say) can stop what the earlier one left running.
 */
export const records = (directory: string) => {
  const file = (pid: number) => join(directory, `${pid}.json`)
  return {
    add: (connector: string, process: Identity) =>
      Effect.tryPromise(async () => {
        await Fs.mkdir(directory, { recursive: true })
        await Fs.writeFile(file(process.pid), JSON.stringify({ connector, process }))
      }).pipe(Effect.catch((error) => Effect.logWarning("Could not record the connector process", error))),
    remove: (pid: number) => Effect.promise(() => Fs.rm(file(pid), { force: true })),
    /** Stops each recorded process that still runs, with its descendants, and forgets every record. */
    stopLeftovers: (grace: Duration.Input) =>
      Effect.gen(function*() {
        const names = yield* Effect.promise(() => Fs.readdir(directory).catch((): Array<string> => []))
        for (const name of names) {
          const path = join(directory, name)
          const text = yield* Effect.promise(() => Fs.readFile(path, "utf8").catch(() => ""))
          const record = Schema.decodeOption(Record)(text)
          if (record._tag === "Some") {
            const processes = yield* tree(record.value.process)
            if (processes.length > 0) {
              yield* Effect.logWarning(
                `Stopping ${processes.length} process(es) of connector ${record.value.connector} left by an earlier daemon`
              )
              yield* terminate(processes, grace)
            }
          }
          yield* Effect.promise(() => Fs.rm(path, { force: true }))
        }
      })
  }
}
