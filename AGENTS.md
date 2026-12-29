# Pi extensions

Work from the npm workspace root (Node 24+). Extensions live in `packages/*`.
Check the affected package for its own `AGENTS.md` before editing.
If dependencies are present but the ignored root `package-lock.json` is missing,
run `npm install --package-lock-only --ignore-scripts`. Hashline tests read it.

## Keep both Pi load paths working

Pi reads `pi.extensions`, not `main`. Choose the manifest for the installation
you're changing:

- **Local checkout:** Root `package.json` selects which extensions load from
  `packages/<name>/index.ts`. Adding a workspace doesn't enable it locally.
  Don't add it to the root list unless it should load for checkout users.
- **npm install:** Each package's `package.json` points to `./extension.mjs`.
  Keep that package-root shim as a default re-export of the tsdown output.
  Pi labels entries by parent directory and filename, so pointing every package
  straight at `dist/index.mjs` makes them indistinguishable in `pi config`.
  Include the shim and build output in `files`.

Keep host-provided `@earendil-works/pi-*` modules and `typebox` external to the
build. Declare the ones you use as peers with development copies for local checks.
Import schema `Type` and `Static` from `typebox`. Existing `complete` and
`registerFauxProvider` calls use `@earendil-works/pi-ai/compat`.

For packaging changes, run `npm run build -w <workspace>` from the root, then
`npm pack --dry-run` in that package. Inspect the file list. The repo test
`tests/pi-manifests.test.ts` checks paths, build configuration and label
uniqueness, not the contents of an actual tarball.

## Verify and deliver

Track work and decisions in `bw` (Beadwork). Add a behavioral test for new logic.
Use workspace scripts while iterating. Before committing, handing off or calling
work complete, run all three gates from the root. Workspace tests alone skip the
repo-level manifest checks.

```sh
npm run lint
npm run test
npm run typecheck
```

All three must pass cleanly. Justify any necessary `biome-ignore` at the site.
Scope fixes to your files. Root `lint:fix` can rewrite another agent's work.

Stage only your paths and check the staged diff for unrelated changes. Make
atomic commits using `type(scope): description - (bead-id)` (omit the suffix
when there's no bead). Commit and close completed beads as part of delivery.
