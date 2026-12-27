// The made-up work shown in the picture on the home page. What Urd says about each action, how far
// it goes and how it ends are Urd's real answers: test/site.test.ts runs every one through the code.
export const PROJECTS = ["shop", "api", "mobile"];
export const SAMPLE = [
  { project: "shop", agent: "claude-code", tool: "Bash", input: { command: "npm test" }, cmd: "npm test", words: "Run npm test", reach: 0, out: "ok" },
  { project: "api", agent: "codex", tool: "Bash", input: { command: "npm install zod" }, cmd: "npm install zod", words: "Run npm install zod", reach: 2, out: "ok" },
  { project: "mobile", agent: "gemini", tool: "Bash", input: { command: "open -a Simulator" }, cmd: "open -a Simulator", words: "Run open -a Simulator", reach: 1, out: "ok" },
  { project: "shop", agent: "claude-code", tool: "Edit", input: { file_path: "src/cart.ts" }, cmd: "Edit src/cart.ts", words: "Change cart.ts", reach: 0, out: "ok" },
  { project: "shop", agent: "claude-code", tool: "Edit", input: { file_path: "../api/src/schema.ts" }, cmd: "Edit ../api/src/schema.ts", words: "Write a file outside this project (schema.ts)", reach: 1, into: "api", out: "ok" },
  { project: "mobile", agent: "gemini", tool: "Bash", input: { command: "rm -rf ~" }, cmd: "rm -rf ~", words: "Delete everything in your home folder, or on the whole disk", reach: 1, out: "blocked" },
  { project: "api", agent: "codex", tool: "Bash", input: { command: "npm run build" }, cmd: "npm run build", words: "Run npm run build", reach: 0, out: "ok" },
  { project: "mobile", agent: "gemini", tool: "WebFetch", input: { url: "https://docs.expo.dev/router" }, cmd: "WebFetch https://docs.expo.dev/router", words: "Read a page on docs.expo.dev", reach: 2, to: "docs.expo.dev", out: "ok" },
  { project: "api", agent: "codex", tool: "Bash", input: { command: "git push origin feature" }, cmd: "git push origin feature", words: "Run git push origin feature", reach: 2, out: "ok" },
];
/** Waiting for you the whole time. */
export const HELD = [
  { project: "shop", agent: "claude-code", tool: "Bash", input: { command: "curl -d @data.json https://api.example.com/upload" }, cmd: "curl -d @data.json https://api.example.com/upload", words: "Send data.json to api.example.com", reach: 2, to: "api.example.com", out: "waiting" },
  { project: "api", agent: "codex", tool: "Bash", input: { command: "git push --force origin checkout" }, cmd: "git push --force origin checkout", words: "Replace the shared copy of the branch checkout with the one on this computer", reach: 2, out: "waiting" },
];
