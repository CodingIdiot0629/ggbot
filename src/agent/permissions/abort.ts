export async function withAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const { promise, reject } = Promise.withResolvers<never>()
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([promise, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return run()
    })])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
