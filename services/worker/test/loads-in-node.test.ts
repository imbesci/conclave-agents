import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../../..");
const SOURCES = [
  "packages/agent-defs/src",
  "packages/harness/src",
  "services/api/src",
  "services/worker/src",
];
const COMMANDS = ["main.ts", "tool-report.ts"];
const LOAD_ALL = `
  const failed = [];
  for (const file of process.argv.slice(1)) {
    await import(file).catch((err) => failed.push(file + ": " + err.message));
  }
  console.log(JSON.stringify(failed));
  process.exit(0);
`;

describe("the source", () => {
  it("loads in plain Node, which is stricter about imports than Vitest", async () => {
    const files = SOURCES.flatMap((folder) =>
      readdirSync(join(REPO, folder), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts") && !COMMANDS.includes(file))
        .map((file) => join(REPO, folder, file)),
    );
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      LOAD_ALL,
      ...files,
    ]);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual([]);
  }, 60_000);
});
