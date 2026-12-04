# Build and install the standalone native client

The standalone Unix executable bundles Node, the native FTown client CLI, its JavaScript dependencies and the local dashboard. Once installed, it supports `client enroll`, `client status` and `client dashboard` without a system Node, npm, OpenSSL executable or hosted app. Strict enrollment and dashboard control need a route to the enrolled bridge over a private network or VPN. Broker-based `workspace remote-request` and `join --remote` currently require the full FTown CLI and its platform WebRTC addon. See [workspace enrollment](bridge-workspace.md).

## Build on each target

Start from an authenticated source revision, the locked bridge dependencies and a verified **Node 26.13.1** distribution for the target OS and CPU. Keep the Node distribution's LICENSE alongside its bin directory. The CI build uses Linux x64 and macOS Arm64 runners. Record the source commit, runtime archive digest, target and resulting manifest in the release record. Assign a new positive release revision for each update. Preserve the release revision across platform variants.

With the lockfile's packages already in the local npm cache, run from the repository root:

```sh
npm --prefix bridge ci --offline --ignore-scripts
npm --prefix bridge run build
node scripts/release/build-native-client.mjs 42 ./out
node --test scripts/release/smoke-native-client.mjs
```

The builder writes the executable and its adjacent JSON manifest. It embeds bundled notices, accessible with `--licenses`. The smoke test builds twice, compares the signed-input manifests and exercises installation, strict enrollment and a dashboard session query using an ephemeral release key. Each build needs the same Node distribution, lockfile and compiled inputs to reproduce the digest. The macOS builder applies an ad hoc signature. Any additional Developer ID signing, entitlements or notarization that modifies the executable must be completed **before** generating and signing the final byte length and SHA-512 digest.

## Sign and distribute

On the release signing host, independently rebuild or check the verified build digest and source evidence. Use a dedicated, owner-only ML-DSA-87 private key file held outside the checkout. For example, for a Linux x64 release:

```sh
artifact=out/ftown-native-linux-x64-r42
node scripts/release/sign-native-client.mjs /offline/ftown-release.pem "$artifact.json" "$artifact.sig"
```

Distribute the executable, exact manifest bytes and detached signature. Deliver the trusted verifier and installer scripts, the ML-DSA-87 release public key, its lowercase SHA-256 DER-SPKI fingerprint, and the minimum supported revision through an independently authenticated bootstrap channel. These scripts require a trusted Node with ML-DSA-87 verification and SQLite. CI tests them on Node 24.22.1 and 26.13.1. A production release needs an operator-owned signing key and a real bootstrap channel.

## Install and update

Keep both scripts in the same directory. Supply the fingerprint and floor obtained through the bootstrap channel. Use a dedicated owner-only installation directory.

```sh
artifact=out/ftown-native-linux-x64-r42
node scripts/release/install-native-client.mjs "$HOME/.ftown-native-bin" release.pub.pem "$FTOWN_RELEASE_PIN" 42 "$artifact.json" "$artifact.sig" "$artifact"
"$HOME/.ftown-native-bin/ftown" client --help
```

Use the same installation directory for updates. The installer locks the directory, stages and verifies the executable, and switches the launcher atomically. It remembers the signing key, the highest revision and its exact digest. Failed verification leaves the current launcher in place. Open dashboard processes take the update on restart.

If the launcher is missing after an interruption, repair from the last verified local artifact:

```sh
node scripts/release/install-native-client.mjs --repair "$HOME/.ftown-native-bin"
```

If the installed executable is damaged, repeat the signed installation of the same release or a newer release. Keep the installation state when restoring the launcher. If the installation directory itself was lost, obtain the current floor and trust anchor from the independent bootstrap channel before reinstalling. A signing-key rotation requires an independently authenticated transition and a fresh installation directory. Client credentials remain in their separate private profile.

The platform CI job is a build and integration check with disposable signing material. Publishing production artifacts, Apple Developer ID/notarization and physical-device acceptance require release-owner credentials and platform verification. Windows and mobile native installers have no shipping target in this workflow.
