/** How each question in the record was answered. Used by the daily summary, the dashboard and the phone. */
import type { LedgerEntry } from "../ledger.js";

/** How an action ended. "earlier": it went ahead on a yes you gave before, such as Let it cook. */
export type Outcome = "ok" | "earlier" | "approved" | "denied" | "blocked" | "sent-back" | "saved" | "asked" | "unanswered";

export const SENT_BACK = /^Sent back to be written plainly/;
/** An approval that carries one of these was given by an earlier yes, not by you just then. */
export const EARLIER_YES = ["allowance", "grant", "trust", "work", "shadow"];

const parse = (s: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** The answers on record for each question, by entry number. A yes counts as a yes; otherwise the last real answer. */
export function answersIn(entries: Array<Pick<LedgerEntry, "tool" | "input">>): Map<number, Record<string, unknown>> {
  const out = new Map<number, Record<string, unknown>>();
  for (const x of entries) {
    if (x.tool !== "Approval") continue;
    const a = parse(x.input);
    if (typeof a.of !== "number" || a.answer === "moved" || out.get(a.of)?.answer === "allow") continue;
    out.set(a.of, a);
  }
  return out;
}

export function outcomeOf(e: Pick<LedgerEntry, "decision" | "summary">, answer: Record<string, unknown> | undefined): Outcome {
  if (e.decision === "deny") return SENT_BACK.test(e.summary) ? "sent-back" : "blocked";
  if (e.decision !== "ask") return "ok";
  const a = answer?.answer;
  if (a === "allow") return EARLIER_YES.some((k) => answer?.[k] !== undefined) ? "earlier" : "approved";
  if (a === "later") return "saved";
  if (a === "abandoned") return "unanswered";
  return a ? "denied" : "asked";
}
