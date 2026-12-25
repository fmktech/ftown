# Bridge package — agent notes

## Harness (local session control)

The package entrypoint's `ftown setup` explicitly installs or upgrades integrations
before bridge startup. For upgrades use `npx ftown@<new-version> setup`; the
installed copied alias does not discover newer packages. Installed
`ftown setup --repair` repairs its current version.

Setup provides:

- `~/.ftown/bin/ftown-harness` — stable CLI entry (wrapper → package `harness-cli.js`)
- `~/.ftown/bridge.json` — port, token, `harness` path
- `~/.ftown/harness-agent.md` — short pointer to the authoritative ftown skill (generated during setup)

Implement command behavior in `src/harness-commands.ts`, `src/sessions-commands.ts`,
and `src/env-commands.ts`. Entry files are thin aliases to `src/ftown-cli.ts`.
`src/setup.ts` owns installation; `src/setup-state.ts` gates ordinary startup
before auth/listeners or data migration. Cleanup migration IDs live in
`src/setup-migrations.ts`; use `ftown setup --repair` to repeat safe checks.

## Versioning

Any PR that changes bridge runtime, shipped assets or build inputs must bump `bridge/package.json` and keep
`bridge/package-lock.json` in sync. CI enforces this because `main` publishes
the bridge package to npm. Tests and agent documentation alone do not require
a version bump; release-only tooling lives at `../scripts/release`. The shared
package-change classifier defines the gate.

Use:

```bash
npm version patch --no-git-tag-version
```

See [npm releases](../docs/npm-release.md) for dual publication and the separate
first-publication/trusted-publisher prerequisites for each package.

### Dev

```bash
npx ftown setup
npm run harness -- status
npm run build   # builds canonical ftown command and compatible launchers
```

### Formats on disk

A user can go back to an older version, and a bridge starts when only the number in `~/.ftown/setup-state.json` differs.
Change a format in `~/.ftown` or in the data folder in a way that an older version cannot read only together with a new
migration id in `src/setup-migrations.ts` and `SETUP_MIGRATION_IDS`: an older version refuses to start when it finds an id
that it does not know. Most stores have no version number of their own and do not notice it themselves.
A test in `src/setup-migrations.test.ts` fails when the number of a stored format goes up without a new id.

### Folders of the installed version

`src/runtime-folders.ts` is the only place that gives the folders beside `~/.ftown/cli` a name. A setup fills `cli-next` and
exchanges it for `cli` by two renames, so `~/.ftown` always holds a whole version. The launchers and a start find it when a setup
was killed in between. A command that is still loading its files at that moment can fail once. `cli-previous` stays until a bridge
of the new version is ready, and must never come back over a version that worked. One rule holds after every single step: the last
whole version that can read the data here never leaves the disk (`isLastReader`, `tidyFolders`; `runtime-folders.test.ts` tries it
for every combination of the folders). Code that runs around the exchange loads its modules before it: afterwards its own folder can have another name.

### The way back from an update

`src/way-back.ts` saves the installed version as `cli-saved` before the old bridge ends; the helper in `src/update-handoff.ts` goes
back when the setup fails or the new bridge does not get ready. Rules for every change there: a running bridge comes first (start
first, write later; a receipt, log or clean-up that fails stops nothing), data is never set back, and nothing is deleted while it
could still be needed. The helper is one copied file and loads the rest from the old version before anything changes.
`update-attempt.json` names the version that is being tried, until it is ready. `src/way-back-process.test.ts` runs all of this with
real bridges and needs `npm run build`.

### Home folder in tests

`src/home.ts` is the only place that asks for the home folder, and refuses the real one in a test. `npm test` gives each test
file a temporary home; run single files with `npm run test:file -- src/<file>.test.ts`. A test that starts a bridge or
another program that outlives a command uses `scripts/test-env/with-test.mjs`, so that it ends when the test is killed.

### Tests before PR

```bash
npm run build
ftown harness status       # requires a task-owned running bridge
```
