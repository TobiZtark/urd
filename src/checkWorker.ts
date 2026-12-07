/**
 * Runs policy checks off the daemon's main thread, so a slow check can be stopped
 * without stopping everything else. See checkPool.ts.
 */
import { parentPort } from "node:worker_threads";
import { evaluate, type Policy } from "./policy.js";
import type { ToolCall } from "./types.js";

let policy: Policy | null = null;

parentPort!.on("message", (m: { id: number; call: ToolCall; policy?: Policy }) => {
  if (m.policy) policy = m.policy;
  try {
    if (!policy) throw new Error("no policy sent");
    parentPort!.postMessage({ id: m.id, verdict: evaluate(m.call, policy) });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e) });
  }
});
