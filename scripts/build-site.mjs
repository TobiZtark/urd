// Builds the website (thatsurd.com) into site-dist/: the files in site/, with the published
// bypass benchmark results put into the page, so it never shows numbers the code doesn't back.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const src = path.join(root, "site");
const out = path.join(root, "site-dist");
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
// The picture is drawn, and moves, by the same files the dashboard and the phone app use, so it can't drift from them.
for (const f of ["glass.js", "motion.js"]) fs.copyFileSync(path.join(root, "relay", "public", f), path.join(out, f));
for (const f of ["geist.woff2", "geist-mono.woff2", "GEIST-LICENSE.txt"]) fs.copyFileSync(path.join(root, "relay", "public", "fonts", f), path.join(out, "fonts", f));
const bench = fs.readFileSync(path.join(root, "docs", "benchmark.json"), "utf8").replace(/</g, "\\u003c");
const page = path.join(out, "index.html");
const html = fs.readFileSync(page, "utf8");
if (!html.includes("/*BENCHMARK*/")) throw new Error("site/index.html has no /*BENCHMARK*/ placeholder");
fs.writeFileSync(page, html.replace("/*BENCHMARK*/", () => bench));
console.log(`Built ${path.relative(root, out)}/`);
