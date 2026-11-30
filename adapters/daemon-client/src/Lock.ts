import { dlopen, FFIType } from "bun:ffi"
import { Effect } from "effect"
import { open } from "node:fs/promises"

const exclusive = 2
const nonBlocking = 4
const unlock = 8

const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 }
})

export const held = (path: string) =>
  Effect.acquireRelease(
    Effect.promise(() => open(path, "a", 0o600)),
    (handle) => Effect.promise(() => handle.close())
  ).pipe(Effect.map((handle) => libc.symbols.flock(handle.fd, exclusive | nonBlocking) === 0))

/**
 * Whether another process holds the lock at `path`. A missing file means nobody does. The probe takes the lock for an
 * instant when it is free, so a daemon starting in that instant refuses to start and its service manager restarts it.
 */
export const heldElsewhere = (path: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const handle = await open(path, "r").catch(() => undefined)
    if (handle === undefined) return false
    try {
      if (libc.symbols.flock(handle.fd, exclusive | nonBlocking) !== 0) return true
      libc.symbols.flock(handle.fd, unlock)
      return false
    } finally {
      await handle.close()
    }
  })
