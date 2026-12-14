import { dlopen, FFIType } from "bun:ffi"
import { Effect } from "effect"
import { constants } from "node:fs"
import { open } from "node:fs/promises"

const exclusive = 2
const nonBlocking = 4
const unlock = 8

const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 }
})

export const held = (path: string, retries = 0) =>
  Effect.acquireRelease(
    Effect.promise(() => open(path, "a", 0o600)),
    (handle) => Effect.promise(() => handle.close())
  ).pipe(Effect.flatMap((handle) => Effect.gen(function*() {
    for (let attempt = 0; ; attempt++) {
      if (libc.symbols.flock(handle.fd, exclusive | nonBlocking) === 0) return true
      if (attempt >= retries) return false
      yield* Effect.sleep("10 millis")
    }
  })))

/** Whether another process holds the lock at `path`. A missing file means nobody does; a file it cannot open counts as held. */
export const heldElsewhere = (path: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const opened = await open(path, constants.O_WRONLY).then(
      (handle) => ({ handle }),
      (error: NodeJS.ErrnoException) => ({ missing: error.code === "ENOENT" })
    )
    if (!("handle" in opened)) return !opened.missing
    const { handle } = opened
    try {
      if (libc.symbols.flock(handle.fd, exclusive | nonBlocking) !== 0) return true
      libc.symbols.flock(handle.fd, unlock)
      return false
    } finally {
      await handle.close()
    }
  })
