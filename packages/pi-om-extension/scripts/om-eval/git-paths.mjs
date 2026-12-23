import { execFileSync } from "node:child_process";

// No patch headers, quoting, rename collapsing or caller-supplied path filters.
// Include the index even if an unstaged change reverses a staged edit.
export function captureGitChangedPaths(cwd, startRevision, env = process.env) {
  if (!/^[0-9a-f]{40}$/.test(startRevision)) throw new Error("Supply the full starting commit SHA");
  const git = (...args) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).split("\0").filter(Boolean);
  const diff = ["diff", "--name-only", "--no-color", "--no-renames", "--no-ext-diff", "-z"];
  return [
    ...new Set([
      ...git(...diff, "--cached", startRevision, "--"),
      ...git(...diff, "--"),
      ...git("ls-files", "--others", "-z", "--"),
    ]),
  ].sort();
}
