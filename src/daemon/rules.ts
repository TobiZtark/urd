/** Fixed rules about who did something and what can't be approved in bulk. */

/**
 * Who to record an action as. Anything that came through the socket without the control token
 * may have come from any program running as you, agents included, so it isn't recorded as you.
 */
export const LOCAL_SOURCES = new Set(["the command line", "the dashboard or command line", "the dashboard"]);
export const who = (by: string) => (LOCAL_SOURCES.has(by) ? "local" : "user");

export const ONE_AT_A_TIME = new Set(["admin-rights", "sudo-password", "tamper-urd", "bait-touched", "money-move", "mcp-first-use"]);

/** Claude Code permission modes where a prompt may be answered without you seeing it. */
export const UNATTENDED_MODES = new Set(["bypassPermissions", "dontAsk", "auto"]);
