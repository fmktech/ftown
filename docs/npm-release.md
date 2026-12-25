# npm releases

Fresh setup uses `npx ftown setup`. The `ftown` and `ftown-bridge` npm packages
contain the same CLI, dependencies, bins and bundled assets. Their manifests
differ only in `name`; both retain the canonical `ftown` command. The source
package stays named `ftown-bridge` for existing integrations and bridge starts.

Every change to bridge runtime, shipped assets or build inputs needs a new version in both `bridge/package.json`
and `bridge/package-lock.json`. Tests, agent docs and external release tooling
do not require a package version or publication; the shared
`scripts/release/package-changes.mjs` classifier gates both bump checks and
automatic publication. The PR check requires a plain version (`x.y.z`) higher than the one on `main`.
The PR bridge-version check also requires the proposed exact version to be
absent from both npm package names at check time. It fails closed on registry
errors. This is not an atomic reservation: concurrent PRs can pass before either
version is published. Require current-base checks and serialize merges (for
example, with a merge queue) to prevent both PRs from landing the same version.
The post-merge immutable-version preflight remains the final safety check.
Explicit workflow dispatch remains available for release recovery. The publish workflow on main checks both exact
npm versions and the `bridge-vVERSION` tag before cutting the panel release.
Only npm's structured E404 is treated as absence. Registry authentication,
network and unexpected response errors stop the release.

In a stack of PRs one bump in the lowest layer is enough, but only if all layers reach `main` together: each
push to `main` publishes. Merge the whole stack with `gh stack merge <stack-number> --merge`, which lands all
layers or none. It makes one merge commit for each layer but pushes them together, so the bridge is published
once, from the top. If a layer is merged alone, its version is published, and every layer above it needs a new
one. The check runs again when the base of a PR changes. Before you merge a PR whose base has changed, look
whether it really did; if not, start it again by hand: it reads the current `main`.

An existing version must have a `gitHead` matching the workflow checkout.
Otherwise bump the version and merge again. A same-commit retry skips packages
that already exist, publishes the missing packages in `ftown`, `ftown-bridge`
order, and logs each skip or acceptance. The publish step fails when npm does
not print `+ name@version` after the registry PUT. A version npm has already
staged is still an E404 to `npm view`. Republishing it returns E409
`previously staged version` for that same version; that conflict counts as
acceptance, and the tag job waits for the public packument. Other publish
errors still fail the step. npm returns before the public packument updates,
so the tag job then polls for up to 90 minutes with
exponential backoff. It pushes `bridge-vVERSION` only when that tag is absent.
Re-running the tag job does not publish again. An existing tag is accepted only
when it resolves to that commit. This permits recovery when only the first
package was published. A manual rerun must select the same commit as the
original release.

## First publication and npm authorization

An authorized npm maintainer must confirm control of the `ftown` name and
perform its authenticated first publication: npm requires a package to exist
before its trusted publisher can be configured. Availability of the name does
not grant this repository publishing permission. See the
[npm trust prerequisites](https://docs.npmjs.com/cli/v11/commands/npm-trust/).

Bootstrap from the intended **final merged commit**, build and pack from that
checkout, and retain its exact `gitHead` in the public artifact. Publish the
matching panel release **before** publishing the public `ftown` artifact, so
users can start solo mode immediately. A workflow retry at that same commit
then recognizes the bootstrap version and publishes any missing compatibility
package. Never bootstrap from the PR branch commit when it differs from the
eventual merged commit.

Configure npm trusted publishing **separately for both packages** using the
[GitHub form](https://docs.npmjs.com/trusted-publishers/) values: organization or
user `fmktech`, repository `ftown`, and workflow filename `publish-bridge.yml`
(the basename, without `.github/workflows/`). Match the GitHub environment if
one is configured. The workflow requires npm >=11.5.1, `id-token: write`, and
provenance support. A trusted publisher for `ftown-bridge` does not authorize
publication of `ftown`.

Grant direct `npm publish` permission, rather than only staged publication;
the [CLI permission flag](https://docs.npmjs.com/cli/v11/commands/npm-trust/)
is `--allow-publish`. No live npm publication is needed to validate or review
these repository changes.

## Release helper and local verification

From repository root, the internal helper provides these commands:

```bash
npm --prefix bridge run build
node --test scripts/release/*.test.mjs
node scripts/release/publish-packages.mjs check-version
node scripts/release/publish-packages.mjs preflight
node scripts/release/publish-packages.mjs pack /absolute/path/to/artifacts
```

`preflight` reads registry metadata and the remote tag without publishing. It
prints the plan and writes `version` to `GITHUB_OUTPUT` when set. `pack` needs a
built package, writes both tarballs to the supplied directory, and prints their
paths. It selects the canonical npm payload once, records the source `gitHead`,
then repacks it under each name. The artifact test compares every extracted
file and its mode, normalizing only the package name.

The workflow alone runs `publish` after the panel release. `tag` is a later job
and runs only after that publish succeeds. These commands repeat the registry
and tag checks; `publish` uses the tarballs with scripts disabled because the
build and parity checks already ran. `tag` refuses to proceed while either
package is missing and can be re-run by itself.

For a local setup smoke, use `npx --yes file:/absolute/path/to/ftown-VERSION.tgz setup`
from a temporary working directory with a fresh temporary HOME, USERPROFILE and
npm cache. This exercises npm's `ftown` bin inference without publishing. The
setup writes integrations to that HOME, so keep this environment isolated.
Readiness and upgrade hints pin the intended version as
`npx ftown@VERSION setup`; append `--repair` for an incomplete current setup.
