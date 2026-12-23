import os from "node:os";
import path from "node:path";

/**
 * Where Urd keeps its files.
 *
 * In production the daemon runs as its own system user and URD_HOME points to
 * a directory only that user can write (see scripts/). In development it
 * defaults to ~/.urd so you can try it without installing anything.
 */
export function urdHome(): string {
  return process.env.URD_HOME ?? path.join(os.homedir(), ".urd");
}

/** The home directory of the person whose agents are being watched. */
export function userHome(): string {
  return process.env.URD_USER_HOME ?? os.homedir();
}

export function policyPath(): string {
  return process.env.URD_POLICY ?? path.join(urdHome(), "policy.yaml");
}

export function ledgerPath(): string {
  return process.env.URD_LEDGER ?? path.join(urdHome(), "ledger.db");
}

export const DEFAULT_PORT = 7341;

export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
}

/** Resolve a path the way the agent's process would see it. */
export function resolveFrom(p: string, cwd: string, home: string): string {
  const expanded = expandHome(p, home);
  return path.resolve(cwd, expanded);
}

/**
 * Convert a glob to a regular expression.
 * Supports `**` (any depth), `*` (within one segment), `?` and `{a,b}`.
 * A pattern with no slash matches the file name anywhere, like .gitignore.
 */
export function globToRegExp(glob: string): RegExp {
  const cached = compiled.get(glob);
  if (cached) return cached;
  const re = compileGlob(glob);
  // Policies hold tens of globs; the bound only matters if something feeds in endless new ones.
  if (compiled.size >= 4096) compiled.clear();
  compiled.set(glob, re);
  return re;
}

/** Compiling a glob is the costly part of a match, and the same few globs are checked against every word of a command. */
const compiled = new Map<string, RegExp>();

function compileGlob(glob: string): RegExp {
  let g = glob;
  if (!g.includes("/")) g = "**/" + g;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "/" && g.slice(i) === "/**") {
      // dir/** matches the directory itself and everything in it
      re += "(?:/.*)?";
      break;
    }
    if (c === "*") {
      if (g[i + 1] === "*") {
        // **/ matches zero or more directories
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const end = g.indexOf("}", i);
      if (end > i) {
        const alts = g.slice(i + 1, end).split(",").map(escapeRe);
        re += "(?:" + alts.join("|") + ")";
        i = end;
      } else {
        re += "\\{";
      }
    } else {
      re += escapeRe(c);
    }
  }
  return new RegExp("^" + re + "$");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

export function matchesAny(absPath: string, globs: string[], home: string): boolean {
  return globs.some((g) => {
    const pattern = expandHome(g, home);
    return globToRegExp(pattern).test(absPath);
  });
}

/** Your own NODE_OPTIONS, which the urd command keeps away from Urd itself and hands to what it starts. */
export function userNodeOptions(): string {
  return process.env.URD_NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? "";
}
