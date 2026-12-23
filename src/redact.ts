/** Mask passwords, tokens and keys inside text before it is stored or sent anywhere. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, "sk-…[hidden]")
    .replace(/\b([sr]k_(?:live|test)_)[A-Za-z0-9]{10,}/g, "$1…[hidden]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "gh…[hidden]")
    .replace(/\b(xox[abprs]-[A-Za-z0-9-]{10,})/g, "xox…[hidden]")
    .replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "$1…[hidden]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "AIza…[hidden]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[hidden token]")
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]")
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]{3,}@/g, "$1[hidden]@")
    .replace(/\b((?:[A-Z0-9_]*_)?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&|]+)/gi, "$1[hidden]")
    .replace(/(--(?:password|token|api-key|secret)[= ])("[^"]*"|'[^']*'|\S+)/gi, "$1[hidden]")
    .replace(/(\s-p)(['"]?)[^\s'"]{4,}\2/g, "$1[hidden]");
}
