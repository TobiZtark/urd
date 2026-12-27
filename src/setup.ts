#!/usr/bin/env node
/**
 * urd-setup: the one command the npm package adds. It installs Urd as its own system user.
 *
 * It isn't called `urd`, because that's the installed command: npm would refuse to replace it, or
 * leave its own copy in its place, one that doesn't know where the running Urd keeps its files.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.js";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) console.log(VERSION);
else if (args.includes("--help") || args.includes("-h")) {
  console.log(`Installs Urd ${VERSION}, or updates the one that's here. Your policy and record are kept.

  sudo urd-setup                                       On your own computer
  sudo urd-setup --user NAME [--enroll URL TOKEN]      On a Linux server or cloud machine

If sudo can't find it:  sudo env "PATH=$PATH" urd-setup
Every file and setting it changes: https://github.com/TobiZtark/urd/blob/main/docs/how-it-works.md#what-the-installer-changes`);
} else {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
  process.exitCode = spawnSync(process.execPath, ["--no-warnings", cli, "install", ...args], { stdio: "inherit" }).status ?? 1;
}
