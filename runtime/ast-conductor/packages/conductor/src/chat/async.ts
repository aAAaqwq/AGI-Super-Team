/**
 * Yield to the macrotask queue so already-pushed DshSession events can be drained
 * by the forwarder loop before a caller finalizes its turn/task.
 */
export async function flushEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}
