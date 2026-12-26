/**
 * A conservative shell command analyzer.
 *
 * It does not run or fully emulate a shell. It splits a command line into the
 * simple commands it would run, removes quoting, unwraps wrappers such as
 * `sudo`, `env`, `xargs` and `bash -c`, and looks inside `$(...)`, backticks,
 * `eval` and aliases. When it cannot tell what will run, it says so, and the
 * policy treats that as risky rather than safe.
 */

export interface SimpleCommand {
  /** Words after quote removal, wrappers stripped. argv[0] is the program. */
  argv: string[];
  /** Files written by output redirection (`>`, `>>`, `&>`, `tee` is handled by detectors). */
  redirectsOut: string[];
  /** True when the program name itself comes from a variable or substitution. */
  dynamicProgram: boolean;
  /** True when this command was fed by a pipe from an earlier command. */
  pipedInput: boolean;
  /** Per argv word: it contains a variable or substitution, so its value is computed at run time. */
  dynamicArgs?: boolean[];
  /** Per argv word: it contains an unquoted wildcard (*, ?, [...]), so the shell expands it. */
  globArgs?: boolean[];
  /** Variables this command sets: NAME=value, export, for NAME in ..., read NAME. */
  assigns?: Assignment[];
  /** The command's arguments are added by xargs from its input. */
  viaXargs?: boolean;
  /** An interpreter (python, node, ...) running code piped into it, which can't be seen. */
  codeFromPipe?: boolean;
  /** Text fed on standard input by a heredoc or here-string (cat > f <<EOF). */
  stdinText?: string;
}

export interface Assignment {
  name: string;
  /** Possible values (one for NAME=value, several for a for loop). */
  values: string[];
  /** True when a value can't be known in advance (read, $(...), positional parameters). */
  unknown: boolean;
}

export interface ShellAnalysis {
  commands: SimpleCommand[];
  /** Inline code passed to interpreters, e.g. `python -c "..."`. */
  inlineCode: string[];
  /** Nesting went deeper than we are willing to follow. */
  tooDeep: boolean;
  /** Quotes or parentheses were left open. */
  malformed: boolean;
  /** Something runs with root rights: sudo, doas, pkexec, run0 or su, however it's spelled. */
  elevated: string[];
}

const ELEVATORS = new Set(["sudo", "doas", "pkexec", "run0", "su"]);
const MAX_DEPTH = 6;

interface RawCommand {
  words: string[];
  dynamic: boolean[];
  glob: boolean[];
  redirectsOut: string[];
  pipedInput: boolean;
  /** Text fed on standard input by a heredoc (<<EOF) or here-string (<<<). */
  stdinText?: string;
}

interface Collector {
  commands: SimpleCommand[];
  inlineCode: string[];
  tooDeep: boolean;
  malformed: boolean;
  elevated: string[];
  /** Variables that can only have one value here: see knownVars. */
  vars: Map<string, string>;
  /** `mktemp` and `pwd` are the real ones: the script doesn't define its own. */
  plainTools: boolean;
  /** Something here could change a variable in a way that can't be followed. */
  unsure: boolean;
}

/** Set by the system or by you before the command starts, so "it's set here" may not be the whole story. */
const FROM_OUTSIDE = /^(SHELL|EDITOR|VISUAL|PAGER|BROWSER|HOME|PWD|OLDPWD|PATH|TMPDIR|USER|LOGNAME|TERM|LANG|IFS|ENV|_|BASH\w*|ZSH\w*|LC_\w+|GIT_\w+|NODE_\w+|PYTHON\w*|LD_\w+|DYLD_\w+)$/;
const LEADING_ASSIGN = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"`\\]*)"|'([^'`$\\]*)'|([^\s;&|()<>`'"\\{}*?[\]]*))[ \t]*(;(?!;)|\n|&&)\s*/;

/**
 * ADB=~/sdk/adb; $ADB devices: what $ADB runs isn't a mystery. Only where there's no doubt: the
 * variable is set to plain text at the very start, before anything that could fail or be skipped,
 * and its name appears nowhere else except to use it. Anything less and it stays unknown.
 */
function knownVars(script: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!script.includes("$") || /\b(eval|source|IFS|alias)\b|(^|[;&|\s])\.\s/.test(script)) return found;
  let rest = script.trimStart();
  // `cd x && A=b; $A` still runs $A when the cd fails, with $A empty. With && all the way, nothing after it runs.
  const allAnd = !/[;\n]|\|\||[^&]&[^&]/.test(script);
  for (let i = 0; i < 50; i++) {
    const skip = /^#[^\n]*\n\s*/.exec(rest) ?? /^cd[ \t]+(?:"[^"`$\\]*"|'[^']*'|[\w@%+=:,.\/~-]+)[ \t]*(;(?!;)|\n|&&)\s*/.exec(rest);
    if (skip) {
      if (skip[1] === "&&" && !allAnd) break;
      rest = rest.slice(skip[0].length);
      continue;
    }
    const m = LEADING_ASSIGN.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
    const name = m[1]!;
    const value = (m[2] ?? m[3] ?? m[4] ?? "").replace(/^\$(?:HOME|\{HOME\})(?=\/)/, "~");
    if (FROM_OUTSIDE.test(name) || !/^[\w@%+=:,.\/~-]+$/.test(value) || value.startsWith("-")) continue;
    const mentions = script.match(new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, "g"))?.length ?? 0;
    const uses = script.match(new RegExp(`\\$(?:${name}(?![A-Za-z0-9_])|\\{${name}\\})`, "g"))?.length ?? 0;
    if (mentions === uses + 1) found.set(name, value);
  }
  return found;
}

export function analyzeShell(script: string): ShellAnalysis {
  const start = (vars: Map<string, string>): Collector => ({ commands: [], inlineCode: [], tooDeep: false, malformed: false, elevated: [], unsure: false, vars, plainTools: !/\b(mktemp|pwd)\s*\(|\bfunction\b|\balias\b/.test(script) });
  let out = start(knownVars(script));
  parseInto(script, 0, out);
  if (out.vars.size) {
    const sets = out.commands.flatMap((c) => c.assigns ?? []);
    const again = [...out.vars.keys()].some((n) => sets.filter((a) => a.name === n).length !== 1);
    if (again || out.unsure || out.malformed || out.tooDeep) {
      out = start(new Map());
      parseInto(script, 0, out);
    }
  }
  const { commands, inlineCode, tooDeep, malformed, elevated } = out;
  return { commands, inlineCode, tooDeep, malformed, elevated };
}

const ALWAYS_UNSURE = new Set(["mapfile", "readarray", "getopts", "unset", "let", "source", ".", "eval", "trap", "shopt", "setopt", "emulate"]);
const SETS_VARIABLES = new Set([...ALWAYS_UNSURE, "printf", "read", "declare", "typeset", "local", "export", "readonly"]);

function parseInto(script: string, depth: number, out: Collector): void {
  if (depth > MAX_DEPTH) {
    out.tooDeep = true;
    return;
  }
  const raws = tokenize(script, depth, out);
  for (const raw of raws) {
    const k = raw.words.findIndex((w) => SETS_VARIABLES.has(basename(w)));
    if (k >= 0 && (ALWAYS_UNSURE.has(basename(raw.words[k]!)) || (basename(raw.words[k]!) === "printf" ? raw.words.some((w) => w.startsWith("-v")) : raw.words.slice(k + 1).some((w, j) => raw.dynamic[k + 1 + j] && !/^[A-Za-z_]\w*=/.test(w))))) out.unsure = true;
    raw.words.forEach((w, i) => {
      if (!raw.dynamic[i] || !out.vars.size) return;
      const m = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})(\/[\w@%+=:,.\/~-]*)?$/.exec(w);
      const value = m ? out.vars.get((m[1] ?? m[2])!) : undefined;
      if (value === undefined) return;
      raw.words[i] = value + (m![3] ?? "");
      raw.dynamic[i] = false;
    });
    unwrap(raw, depth, out);
  }
}

/** Find the index of the `)` that closes the `(` at `start`, honouring quotes. */
function findClosingParen(s: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return -1;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function tokenize(s: string, depth: number, out: Collector): RawCommand[] {
  const commands: RawCommand[] = [];
  const fresh = (piped: boolean): RawCommand => ({ words: [], dynamic: [], glob: [], redirectsOut: [], pipedInput: piped });
  let cur: RawCommand = fresh(false);
  let word = "";
  let wordStarted = false;
  let wordDynamic = false;
  let wordGlob = false;
  /** Where in the word unquoted characters are: only those can start a brace expansion. */
  let unquoted: number[] = [];
  let expectRedirect: "out" | "in" | "heredoc" | "heredoc-strip" | "herestring" | null = null;
  /** Heredocs whose bodies start after the next newline. */
  const pendingHeredocs: Array<{ delim: string; strip: boolean; cmd: RawCommand }> = [];

  const endWord = () => {
    if (!wordStarted) return;
    if (expectRedirect === "out") {
      cur.redirectsOut.push(word);
    } else if (expectRedirect === "in") {
      // input redirection target: nothing to record
    } else if (expectRedirect === "heredoc" || expectRedirect === "heredoc-strip") {
      pendingHeredocs.push({ delim: word, strip: expectRedirect === "heredoc-strip", cmd: cur });
    } else if (expectRedirect === "herestring") {
      cur.stdinText = word;
    } else {
      // {rm,-rf,~} is three words to the shell: expand braces first, as bash does.
      const words = unquoted.length ? expandBraces(word, new Set(unquoted)) : [word];
      if (words === null) out.malformed = true;
      for (const w of words ?? [word]) {
        cur.words.push(w);
        cur.dynamic.push(wordDynamic);
        cur.glob.push(wordGlob);
      }
    }
    expectRedirect = null;
    word = "";
    wordStarted = false;
    wordDynamic = false;
    wordGlob = false;
    unquoted = [];
  };

  const endCommand = (nextPiped: boolean) => {
    endWord();
    if (cur.words.length > 0 || cur.redirectsOut.length > 0) commands.push(cur);
    cur = fresh(nextPiped);
  };

  /** Read heredoc bodies that start at `start`; returns where normal parsing resumes. */
  const readHeredocs = (start: number): number => {
    let i = start;
    for (const h of pendingHeredocs.splice(0)) {
      const lines: string[] = [];
      let found = false;
      while (i < s.length) {
        const nl = s.indexOf("\n", i);
        const end = nl < 0 ? s.length : nl;
        const line = s.slice(i, end);
        i = nl < 0 ? s.length : nl + 1;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) {
          found = true;
          break;
        }
        lines.push(line);
      }
      if (!found) out.malformed = true;
      h.cmd.stdinText = lines.join("\n");
    }
    return i;
  };

  const substitute = (inner: string) => {
    // Commands inside $(...) or backticks run too.
    parseInto(inner, depth + 1, out);
    const plain = out.plainTools ? inner.trim() : "";
    // A new temporary folder, and the folder it's in: known well enough.
    word += /^mktemp( -d)?( -t [\w.-]+)?$/.test(plain) ? "$TMPDIR/new-temporary" : plain === "pwd" ? "$PWD" : "$(…)";
    wordStarted = true;
    wordDynamic = true;
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    const next = s[i + 1];

    // Comments start only at the beginning of a word.
    if (c === "#" && !wordStarted) {
      const nl = s.indexOf("\n", i);
      i = nl < 0 ? s.length : nl;
      continue;
    }

    if (c === "\\") {
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next !== undefined) word += next;
      wordStarted = true;
      i += 2;
      continue;
    }

    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) {
        out.malformed = true;
        word += s.slice(i + 1);
        wordStarted = true;
        i = s.length;
        continue;
      }
      word += s.slice(i + 1, j);
      wordStarted = true;
      i = j + 1;
      continue;
    }

    if (c === '"') {
      wordStarted = true;
      i++;
      let closed = false;
      while (i < s.length) {
        const d = s[i]!;
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1]!)) {
          if (s[i + 1] !== "\n") word += s[i + 1];
          i += 2;
          continue;
        }
        if (d === "$" && s[i + 1] === "(") {
          const end = findClosingParen(s, i + 1);
          if (end < 0) {
            out.malformed = true;
            i = s.length;
            break;
          }
          substitute(s.slice(i + 2, end));
          i = end + 1;
          continue;
        }
        if (d === "`") {
          const end = s.indexOf("`", i + 1);
          if (end < 0) {
            out.malformed = true;
            i = s.length;
            break;
          }
          substitute(s.slice(i + 1, end));
          i = end + 1;
          continue;
        }
        if (d === "$") wordDynamic = wordDynamic || /[A-Za-z_{]/.test(s[i + 1] ?? "");
        word += d;
        i++;
      }
      if (!closed) out.malformed = true;
      continue;
    }

    if (c === "$" && next === "(") {
      const end = findClosingParen(s, i + 1);
      if (end < 0) {
        out.malformed = true;
        i = s.length;
        continue;
      }
      substitute(s.slice(i + 2, end));
      i = end + 1;
      continue;
    }

    if (c === "`") {
      const end = s.indexOf("`", i + 1);
      if (end < 0) {
        out.malformed = true;
        i = s.length;
        continue;
      }
      substitute(s.slice(i + 1, end));
      i = end + 1;
      continue;
    }

    // Process substitution <(...) and >(...)
    if ((c === "<" || c === ">") && next === "(") {
      const end = findClosingParen(s, i + 1);
      if (end < 0) {
        out.malformed = true;
        i = s.length;
        continue;
      }
      endWord();
      parseInto(s.slice(i + 2, end), depth + 1, out);
      i = end + 1;
      continue;
    }

    if (c === "$") {
      wordDynamic = wordDynamic || /[A-Za-z_{0-9@*#?!-]/.test(next ?? "");
      word += c;
      wordStarted = true;
      i++;
      continue;
    }

    // Separators
    if (c === "\n") endWord(); // a heredoc's delimiter may be the last word on the line
    if (c === "\n" && pendingHeredocs.length > 0) {
      endCommand(false);
      i = readHeredocs(i + 1);
      continue;
    }
    if (c === "\n" || c === ";") {
      endCommand(false);
      i++;
      continue;
    }
    if (c === "&") {
      if (next === "&") {
        endCommand(false);
        i += 2;
        continue;
      }
      if (next === ">") {
        // &> file  /  &>> file
        endWord();
        expectRedirect = "out";
        i += s[i + 2] === ">" ? 3 : 2;
        continue;
      }
      endCommand(false);
      i++;
      continue;
    }
    if (c === "|") {
      if (next === "|") {
        endCommand(false);
        i += 2;
        continue;
      }
      endCommand(true);
      i += next === "&" ? 2 : 1;
      continue;
    }
    if (c === "(" || c === ")") {
      endCommand(false);
      i++;
      continue;
    }

    // Redirections
    if (c === ">" || c === "<") {
      // A word made only of digits right before is a file descriptor, not an argument.
      if (wordStarted && /^\d+$/.test(word) && !wordDynamic) {
        word = "";
        wordStarted = false;
      } else {
        endWord();
      }
      if (c === ">") {
        let j = i + 1;
        if (s[j] === ">" || s[j] === "|") j++;
        if (s[j] === "&") {
          // >&2 duplicates a descriptor; >&file is rare. Skip a following digit.
          j++;
          if (/\d/.test(s[j] ?? "")) {
            j++;
            i = j;
            continue;
          }
        }
        expectRedirect = "out";
        i = j;
        continue;
      }
      // Input: <, <<, <<-, <<<, <&
      if (s[i + 1] === "<" && s[i + 2] === "<") {
        expectRedirect = "herestring";
        i += 3;
        continue;
      }
      if (s[i + 1] === "<") {
        const strip = s[i + 2] === "-";
        expectRedirect = strip ? "heredoc-strip" : "heredoc";
        i += strip ? 3 : 2;
        continue;
      }
      let j = i + 1;
      if (s[j] === "&") j++;
      expectRedirect = "in";
      i = j;
      continue;
    }

    if (c === " " || c === "\t") {
      endWord();
      i++;
      continue;
    }

    if (c === "*" || c === "?" || c === "[") wordGlob = true;
    if (c === "{" || c === "}" || c === ",") unquoted.push(word.length);
    word += c;
    wordStarted = true;
    i++;
  }
  endCommand(false);
  return commands;
}

const MAX_BRACE_WORDS = 64;

/**
 * Bash brace expansion: a{b,c}d is abd acd, {1..3} is 1 2 3. Only braces and commas that
 * weren't quoted count (`at` holds their positions). Returns null when it would make too many
 * words to check, so the command is treated as one Urd can't read.
 */
export function expandBraces(word: string, at: Set<number>): string[] | null {
  // The first unquoted { with a matching } and a top-level comma or a range inside.
  for (let open = 0; open < word.length; open++) {
    if (word[open] !== "{" || !at.has(open)) continue;
    let depth = 0;
    const commas: number[] = [];
    let close = -1;
    for (let j = open + 1; j < word.length; j++) {
      if (!at.has(j)) continue;
      if (word[j] === "{") depth++;
      else if (word[j] === "}") {
        if (depth === 0) {
          close = j;
          break;
        }
        depth--;
      } else if (word[j] === "," && depth === 0) commas.push(j);
    }
    if (close < 0) continue;
    const before = word.slice(0, open);
    const after = word.slice(close + 1);
    const shift = (n: number) => new Set([...at].filter((p) => p > close).map((p) => p - close - 1 + n));
    let parts: Array<{ text: string; at: Set<number> }>;
    if (commas.length) {
      const bounds = [open, ...commas, close];
      parts = bounds.slice(0, -1).map((b, k) => ({ text: word.slice(b + 1, bounds[k + 1]), at: new Set([...at].filter((p) => p > b && p < bounds[k + 1]!).map((p) => p - b - 1)) }));
    } else {
      const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(word.slice(open + 1, close));
      if (!m) continue;
      const num = /^-?\d+$/.test(m[1]!);
      const a = num ? Number(m[1]) : m[1]!.charCodeAt(0);
      const b = num ? Number(m[2]) : m[2]!.charCodeAt(0);
      const step = Math.max(1, Math.abs(Number(m[3] ?? 1)));
      if (Math.abs(b - a) / step >= MAX_BRACE_WORDS) return null;
      parts = [];
      for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? step : -step) parts.push({ text: num ? String(v) : String.fromCharCode(v), at: new Set() });
    }
    const out: string[] = [];
    for (const p of parts) {
      const head = before + p.text;
      const marks = new Set<number>([...[...at].filter((x) => x < open), ...[...p.at].map((x) => x + open), ...shift(head.length)]);
      const more = expandBraces(head + after, marks);
      if (more === null) return null;
      out.push(...more);
      if (out.length > MAX_BRACE_WORDS) return null;
    }
    return out;
  }
  return [word];
}

function basename(p: string): string {
  const parts = p.split("/");
  return parts[parts.length - 1] ?? p;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "busybox"]);
const KEYWORDS = new Set(["{", "}", "!", "then", "do", "done", "else", "elif", "fi", "if", "while", "until", "time", "coproc", "esac", ";;"]);
/** Builtins that set variables: export NAME=value, local NAME=value, ... */
const DECLARE = new Set(["export", "declare", "local", "readonly", "typeset"]);
const INTERPRETER_INLINE: Record<string, string[]> = {
  python: ["-c"],
  python3: ["-c"],
  node: ["-e", "--eval", "-p", "--print"],
  deno: ["eval"],
  bun: ["-e", "--eval"],
  perl: ["-e", "-E"],
  ruby: ["-e"],
  php: ["-r"],
  osascript: ["-e"],
};

/** Options that take a value, per wrapper, so we can skip them correctly. */
const WRAPPER_ARG_OPTS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "--user", "--group", "--host", "--prompt"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  xargs: new Set(["-I", "-i", "-n", "-P", "-L", "-l", "-d", "-E", "-e", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  ionice: new Set(["-c", "-n", "-p"]),
  watch: new Set(["-n", "--interval", "-d"]),
  exec: new Set(["-a"]),
  nohup: new Set(),
  command: new Set(),
  builtin: new Set(),
  caffeinate: new Set(["-t", "-w"]),
  unbuffer: new Set(),
  chronic: new Set(),
  npx: new Set(["-p", "--package", "--registry", "--cache", "--userconfig"]),
  bunx: new Set(["-p", "--package"]),
};

function skipOptions(words: string[], start: number, argOpts: Set<string>): number {
  let i = start;
  while (i < words.length) {
    const w = words[i]!;
    if (w === "--") return i + 1;
    if (!w.startsWith("-") || w === "-") break;
    if (argOpts.has(w)) {
      i += 2;
      continue;
    }
    // --opt=value or clustered short options
    i++;
  }
  return i;
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s;

function unwrap(raw: RawCommand, depth: number, out: Collector): void {
  let words = raw.words.slice();
  let dyn = raw.dynamic.slice();
  let glob = raw.glob.slice();
  let guard = 0;
  let viaXargs = false;
  const assigns: Assignment[] = [];
  const drop = (n: number) => {
    words = words.slice(n);
    dyn = dyn.slice(n);
    glob = glob.slice(n);
  };
  const emitAssigns = () => {
    if (assigns.length) out.commands.push({ argv: [], redirectsOut: raw.redirectsOut, dynamicProgram: false, pipedInput: raw.pipedInput, assigns });
  };

  while (words.length > 0 && guard++ < 20) {
    // Leading keywords
    if (KEYWORDS.has(words[0]!)) {
      drop(1);
      continue;
    }
    // Variable assignments. Alone, they set the variable for the rest of the command line.
    const leading: Assignment[] = [];
    while (words.length > 0) {
      const m = ASSIGN.exec(words[0]!);
      if (!m) break;
      leading.push({ name: m[1]!, values: [m[2]!], unknown: false });
      drop(1);
    }
    if (leading.length) {
      // NAME=value cmd sets it for that command only; counting it as set is the cautious reading.
      assigns.push(...leading);
      continue;
    }
    const first = words[0]!;
    // for NAME in a b c   /   select NAME in ...
    if (first === "for" || first === "select") {
      const name = words[1];
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        const hasIn = words[2] === "in";
        assigns.push({ name, values: hasIn ? words.slice(3) : [], unknown: !hasIn });
      }
      emitAssigns();
      return;
    }
    // case WORD in  — the patterns that follow are not commands' arguments
    if (first === "case") return;
    // read NAME...  — values come from input, so they can't be known
    if (first === "read") {
      for (const w of words.slice(1)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) assigns.push({ name: w, values: [], unknown: true });
      emitAssigns();
      return;
    }
    if (DECLARE.has(first)) {
      for (const w of words.slice(1)) {
        const m = ASSIGN.exec(w);
        if (m) assigns.push({ name: m[1]!, values: [m[2]!], unknown: false });
      }
      emitAssigns();
      return;
    }
    // Function definitions: name() { ... } were split at the parens.
    const prog = basename(words[0]!);

    // npm exec / npm x / pnpm exec / pnpm dlx / yarn dlx / bun x run another program: unwrap them like npx.
    if (["npm", "pnpm", "yarn", "bun"].includes(prog) && ["exec", "x", "dlx"].includes(words[1] ?? "") && !dyn[0]) {
      const start = skipOptions(words, 2, new Set(["-p", "--package", "-c", "--call", "-w", "--workspace"]));
      const call = words.findIndex((w, k) => k >= 2 && k < start && (w === "-c" || w === "--call"));
      if (call >= 0 && words[call + 1] !== undefined) {
        parseInto(words[call + 1]!, depth + 1, out);
        return;
      }
      drop(start);
      continue;
    }

    if (ELEVATORS.has(prog) && !dyn[0]) out.elevated.push(prog);
    if (prog in WRAPPER_ARG_OPTS && !dyn[0]) {
      if (prog === "xargs") viaXargs = true;
      if (prog === "npx" || prog === "bunx") {
        // npx -c 'command string'
        const c = words.findIndex((w) => w === "-c" || w === "--call");
        if (c >= 0 && words[c + 1] !== undefined) {
          parseInto(words[c + 1]!, depth + 1, out);
          return;
        }
      }
      let start = skipOptions(words, 1, WRAPPER_ARG_OPTS[prog]!);
      if (prog === "env") {
        // env may use -S "string" to pass a whole command line
        const sIdx = raw.words.indexOf("-S");
        if (sIdx >= 0 && raw.words[sIdx + 1]) {
          parseInto(raw.words[sIdx + 1]!, depth + 1, out);
        }
        while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!)) start++;
      }
      if (prog === "timeout" && start < words.length) start++; // the duration
      if (prog === "command" && (words.includes("-v") || words.includes("-V"))) {
        // `command -v x` only looks a program up.
        words = [];
        break;
      }
      drop(start);
      continue;
    }

    if (prog === "flock" && words.length > 2) {
      // flock [opts] file command...
      const start = skipOptions(words, 1, new Set(["-w", "-E"]));
      drop(start + 1);
      continue;
    }

    if (SHELLS.has(prog)) {
      // bash -c 'script', bash -lc 'script', sh -ec 'script'
      for (let k = 1; k < words.length; k++) {
        const w = words[k]!;
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w) && words[k + 1] !== undefined) {
          parseInto(words[k + 1]!, depth + 1, out);
          return;
        }
      }
      // A shell with no -c and no script file reads commands from stdin.
      const hasScriptFile = words.slice(1).some((w) => !w.startsWith("-"));
      if (!hasScriptFile && raw.stdinText !== undefined && !raw.pipedInput) {
        // bash <<EOF ... EOF: the heredoc is the script, so check it.
        parseInto(raw.stdinText, depth + 1, out);
        return;
      }
      out.commands.push({
        argv: words,
        redirectsOut: raw.redirectsOut,
        dynamicProgram: dyn[0] ?? false,
        pipedInput: raw.pipedInput || !hasScriptFile,
      });
      return;
    }

    if (prog === "eval") {
      parseInto(words.slice(1).join(" "), depth + 1, out);
      return;
    }

    if (prog === "su") {
      const cIdx = words.findIndex((w) => w === "-c" || w === "--command");
      if (cIdx >= 0 && words[cIdx + 1] !== undefined) {
        parseInto(words[cIdx + 1]!, depth + 1, out);
        return;
      }
    }

    if (prog === "alias") {
      for (const w of words.slice(1)) {
        const eq = w.indexOf("=");
        if (eq > 0) parseInto(w.slice(eq + 1), depth + 1, out);
      }
      // the alias command itself is harmless; fall through to record it
    }

    const inlineFlags = INTERPRETER_INLINE[prog.replace(/[0-9.]+$/, "")] ?? INTERPRETER_INLINE[prog];
    let readsCodeFromStdin = false;
    if (inlineFlags) {
      let inline = false;
      for (let k = 1; k < words.length; k++) {
        if (inlineFlags.includes(words[k]!) && words[k + 1] !== undefined) {
          out.inlineCode.push(words[k + 1]!);
          inline = true;
        }
      }
      // python3 - <<EOF, node <<EOF, python3 with no script: the code comes from standard input.
      const rest = words.slice(1);
      const script = rest.find((w) => !w.startsWith("-"));
      const module = rest.includes("-m");
      if (!inline && !module && (script === undefined || script === "-")) {
        if (raw.stdinText !== undefined) out.inlineCode.push(raw.stdinText);
        else readsCodeFromStdin = true;
      }
    }
    if (readsCodeFromStdin && raw.pipedInput) {
      out.commands.push({ argv: words, redirectsOut: raw.redirectsOut, dynamicProgram: false, pipedInput: true, codeFromPipe: true } as SimpleCommand);
      return;
    }
    break;
  }

  emitAssigns();
  if (words.length === 0 && raw.redirectsOut.length === 0) return;
  out.commands.push({
    argv: words,
    redirectsOut: raw.redirectsOut,
    dynamicProgram: dyn[0] ?? false,
    pipedInput: raw.pipedInput,
    dynamicArgs: dyn,
    globArgs: glob,
    viaXargs,
    ...(raw.stdinText !== undefined ? { stdinText: raw.stdinText } : {}),
  });
}

const CODE_RUNNERS = /^(python[\d.]*|pypy[\d.]*|node|nodejs|bun|tsx|ts-node|perl|ruby|php|deno)$/;
const SHELL_VALUE_OPTS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/**
 * The script file a command runs, if any: bash x.sh, source x.sh, ./x.sh, python x.py.
 * kind "auto" means the file is run directly, so its first line (#!) says what it is.
 */
export function scriptRun(cmd: SimpleCommand): { path: string; kind: "shell" | "code" | "auto" } | null {
  if (!cmd.argv.length || cmd.dynamicProgram) return null;
  const prog = programName(cmd);
  const firstFile = (from: number, valueOpts: Set<string> = new Set()) => {
    for (let i = from; i < cmd.argv.length; i++) {
      const a = cmd.argv[i]!;
      if (a === "--") return cmd.argv[i + 1] ?? null;
      if (valueOpts.has(a)) { i++; continue; }
      if (a.startsWith("-") || a.startsWith("+")) continue;
      return cmd.dynamicArgs?.[i] ? null : a;
    }
    return null;
  };
  if (SHELLS.has(prog)) {
    if (cmd.argv.slice(1).some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))) return null;
    const f = firstFile(1, SHELL_VALUE_OPTS);
    return f ? { path: f, kind: "shell" } : null;
  }
  if (prog === "source" || prog === ".") return cmd.argv[1] && !cmd.dynamicArgs?.[1] ? { path: cmd.argv[1], kind: "shell" } : null;
  if (CODE_RUNNERS.test(prog)) {
    if (cmd.argv.some((a) => ["-c", "-e", "--eval", "-p", "--print", "-m", "-E", "-r"].includes(a))) return null;
    const from = prog === "deno" && cmd.argv[1] === "run" ? 2 : 1;
    const f = firstFile(from, new Set(["-W", "-X", "-I", "--require", "--import", "--loader", "-r"]));
    return f && f !== "-" ? { path: f, kind: "code" } : null;
  }
  if (cmd.argv[0]!.includes("/")) return { path: cmd.argv[0]!, kind: "auto" };
  return null;
}

export function programName(cmd: SimpleCommand): string {
  return cmd.argv[0] ? basename(cmd.argv[0]) : "";
}
