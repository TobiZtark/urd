/**
 * Reads the record for the daemon, off its main thread. See recordReader.ts.
 * It opens the record read-only and is given public keys only, so it can't add to it or sign anything.
 */
import { parentPort, workerData } from "node:worker_threads";
import { Ledger, type RecordKeys } from "../ledger.js";
import { backupRecord } from "./backups.js";
import { RecordViews } from "./recordViews.js";

const { file, keys } = workerData as { file: string; keys: RecordKeys };
const ledger = new Ledger(file, { readOnly: keys });
const views = new RecordViews(ledger);

parentPort!.on("message", (m: { id: number; name: string; args: unknown[] }) => {
  try {
    const value =
      m.name === "backup"
        ? backupRecord(ledger, m.args[0] as string, m.args[1] as string)
        : // One moment of the record for the whole question, however many entries arrive meanwhile.
          ledger.atOneMoment(() => (views[m.name as keyof RecordViews] as (...a: unknown[]) => unknown).apply(views, m.args));
    parentPort!.postMessage({ id: m.id, value });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e) });
  }
});
