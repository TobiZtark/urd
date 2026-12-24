/** The default policy, but asking about every read of a secrets file: for tests of what happens around that question. */
import fs from "node:fs";
import { DEFAULT_POLICY_YAML } from "../src/defaultPolicy.js";

export function askPolicy(file: string): string {
  const text = DEFAULT_POLICY_YAML.replace("secretReads: hide ", "secretReads: ask ");
  if (text === DEFAULT_POLICY_YAML) throw new Error("the default policy no longer has secretReads: hide");
  fs.writeFileSync(file, text);
  return file;
}
