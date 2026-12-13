/** In-process serialization primitives. Cross-process safety lives in durable-write.js. */

/**
 * One promise tail: mutations run in submission order and a failed step never
 * blocks its successors. Reads stay concurrent by not using the queue.
 */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return {
    /** Run `fn` after every previously queued task. */
    run(fn) {
      const run = tail.then(fn, fn);
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

/** Reusable JSON comparison for small request/response snapshots. */
export function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
