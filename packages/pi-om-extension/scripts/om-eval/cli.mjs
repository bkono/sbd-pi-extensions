#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { captureGitChangedPaths } from "./git-paths.mjs";
import { comparePair, scoreCaptures } from "./scorer.ts";

const [command, ...args] = process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
function run() {
  if (command === "score" && args.length) return scoreCaptures(args.flatMap(read));
  if (command === "compare" && args.length === 2) return comparePair(read(args[0]), read(args[1]));
  if (command === "paths" && args.length === 2) return captureGitChangedPaths(...args);
  throw new Error(
    "Usage: cli.mjs score FILE... | compare BASE CANDIDATE | paths WORKTREE START_SHA",
  );
}
try {
  console.log(JSON.stringify(run(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
