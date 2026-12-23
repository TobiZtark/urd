/**
 * What an MCP tool does, judged by its name: MCP has no reliable way for a server to say, so this
 * is a reading of the words people use for tools. A server can name a tool anything, which is why
 * tools nobody here has used before are asked about once, whatever they're called.
 */
export type McpKind = "read" | "write" | "delete" | "money" | "send";

const READ = new Set(["get", "list", "search", "read", "find", "fetch", "query", "describe", "show", "view", "lookup", "count", "check", "status", "browse", "inspect", "explain", "download", "retrieve", "resolve", "whoami", "help"]);
const DELETE = new Set(["delete", "remove", "drop", "destroy", "purge", "terminate", "wipe", "truncate", "erase", "revoke", "deprovision", "trash"]);
const MONEY = new Set(["refund", "refunds", "charge", "charges", "pay", "payment", "payments", "payout", "payouts", "transfer", "transfers", "purchase", "buy", "checkout", "withdraw", "withdrawal", "wire", "donate"]);
const SEND = new Set(["send", "post", "publish", "share", "reply", "forward", "invite", "tweet", "dm", "broadcast", "email", "sms"]);
/** Taking these off something is everyday tidying, not deleting. */
const SMALL = new Set(["label", "labels", "tag", "tags", "reaction", "reactions", "assignee", "assignees", "reviewer", "reviewers", "filter", "star"]);

export function mcpWords(tool: string): string[] {
  return tool.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

export function mcpServerOf(toolName: string): string {
  return toolName.replace(/^mcp__/, "").split("__")[0] ?? "";
}

export function mcpKind(toolName: string): McpKind {
  const parts = toolName.replace(/^mcp__/, "").split("__");
  const server = mcpWords(parts.length > 1 ? parts[0]! : "");
  let words = mcpWords(parts.length > 1 ? parts.slice(1).join("_") : parts[0]!);
  // slack_post_message: skip the server's own name in front.
  while (words.length > 1 && server.includes(words[0]!)) words = words.slice(1);
  const lead = words[0] ?? "";
  // The first word is the verb: get_payment and list_refunds only look, whatever they look at.
  if (READ.has(lead)) return words.some((w) => DELETE.has(w)) && words.includes("and") ? "delete" : "read";
  if (words.some((w) => DELETE.has(w)) && !words.some((w) => SMALL.has(w))) return "delete";
  if (words.some((w) => MONEY.has(w))) return "money";
  if (words.some((w) => SEND.has(w)) || (words.includes("message") && !words.some((w) => READ.has(w)))) return "send";
  if (words.some((w) => READ.has(w)) && !/^(create|add|update|set|write|edit|run|execute|start|stop|put|insert|move|rename|upload)$/.test(lead)) return "read";
  return "write";
}
