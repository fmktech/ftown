# Create and use a bridge-owned workspace

Each workspace has its own signed device roster, project data and discovery scope. You can create a workspace and pair on a private network without a hosted account. One bridge approves new devices. Other bridges verify the roster locally and can keep serving while the enrollment bridge is offline.

## Trusted-local start and pair

Use this configuration for sessions you trust with the enrollment account's access. For a separate enrollment account, follow [Run an isolated workspace enrollment writer](workspace-writer.md). Install a trusted copy of the same FTown release on the participating computers. On the first bridge, run these commands in an owner-controlled terminal:

```sh
ftown init --recovery-kit /path/to/private-offline-storage/ftown-recovery.json
ftown start
```

`ftown start` backgrounds the bridge and writes to `~/.ftown/logs/bridge.log`.
Use `ftown stop` for graceful shutdown or `ftown start --foreground` to keep
the bridge attached to its terminal. A background bridge upgrades itself from the
stable npm release channel. Pass `--no-allow-updates` to turn that off.

`ftown restart` restarts a background bridge with the options and environment it
was started with, for example after a manual upgrade. `ftown restart --no-allow-updates`
also turns updates off. Sessions in tmux reattach. Port forwards return, but
connections open through them end. If direct sessions are running, the command says how many and needs `--force`, because a restart ends them.

The strict policy is the default. Keep the recovery kit and its passphrase available separately. In another terminal on that bridge, run `ftown invite`. Run the displayed `ftown join` command on the new bridge and paste the invitation secret when prompted. Compare the confirmation code on both computers. Approve that exact request on the enrollment bridge, then start the new bridge. Invitations expire after ten minutes and admit one identity. `ftown workspace pending` lists pending approvals and `ftown workspace cancel <invite-id>` cancels one.

The `--local-only` flag limits FTown discovery and data connections to available private paths, including a reachable VPN. The separate writer account provides enrollment isolation. Use `ftown bridges --probe --json` to see the authenticated peer, link type and negotiated protection. A direct link can reconnect after both ends restart. Machine reboot preserves project data. Terminals depend on the underlying session runtime.

## Connect an installed strict client

On the enrollment bridge itself, run `ftown dashboard`, confirm the local client enrollment on first use, and open the one-use browser URL it prints. Keep the command running. For a workspace in a custom data directory, pass `--data-dir` with that directory.

To enroll a different computer, run `ftown invite --role client` on the writer. Run the printed enrollment command in a terminal on the joining computer. Approve the matching code on the writer. Then run `ftown client dashboard` on the client and open its private, one-use local URL. The dashboard can list sessions, read their output and queue a message on the selected bridge. `--bridge-id` chooses another enrolled bridge. The local browser renders bundled assets. The FTown process handles mutual post-quantum TLS and the enrolled key. Protect the local OS account and private client directory.

The security of the first installer depends on its source, including the verifier and trusted release key. Use an independently verified distribution for a strict deployment. Passing integration tests does not authenticate a package downloaded from a registry. The [offline release verifier](../../scripts/release/verify-native-client.mjs) checks the independently pinned release key, minimum revision, platform and artifact digest. See the [native client release runbook](native-client-release.md) for the offline builder, signer, installer and repair commands.

## Enroll a native device across networks

Use this opt-in path when the enrollment bridge and the joining device have no shared LAN or private VPN. Both devices need a native runtime with ML-KEM support (Node 24 or newer), and the chosen HTTPS FTown signal broker needs the `0014_workspace_invite_signals.sql` migration.

1. On the joining device, run `ftown workspace remote-request request.json`. Send the request file to the enrollment owner through an independently trusted channel. For a native client, add `--data-dir ~/.ftown/native-client` here and on `ftown join`.
2. On the enrollment device, run `ftown invite --remote-request request.json --broker https://your-ftown-ui.example --out invite.json`. Add `--data-dir` for a separate writer directory and `--role client` for a native client. Keep this command open. Share the owner-only invitation file through the independently trusted channel. The file contains the enrollment secret. Keep it private and preserve its owner-only permissions on the joining device.
3. Run `ftown join invite.json --remote` on the joining device. Compare the code on both trusted devices and approve the exact request with `ftown approve <invite-id> <comparison>` in a second writer terminal.

Each invitation file opens one short-lived signal slot for a single WebRTC negotiation. Both sides pin the certificates exchanged in the two files. The broker sees the signal authorization and the sealed WebRTC offer and answer. Enrollment requests, secrets and signed roster receipts travel directly through pinned hybrid TLS. Public STUN is off by default. Add `--public-ice` to both commands to opt in to public STUN discovery. If FTown reports **No direct path**, try a private VPN or a different network. If it reports **The connection broke while it was being set up**, a path was found, and a new invitation is enough: stop the open invite command and begin again at step 2.

`ftown workspace cancel <invite-id>` cancels an unused invitation. Revoking a member also cancels outstanding remote invitations. If approval was saved but the joining device lost its receipt, repeat the writer command with `--resume invite.json` and a fresh `--out` path. Share that new file with the same joining profile. The writer reuses the approved receipt and creates a fresh single-use signal slot. After enrollment, native dashboard control still needs a private route to its target bridge.

## Invite a phone from the dashboard

On an enrolled browser, open **Security**. Its map shows the clients and bridges in the signed workspace roster. Select **This browser** (or its device name) to find its endpoint ID. On the workspace writer, authorize that particular browser once:

```sh
ftown workspace browser-devices grant-enrollment <endpoint-id>
```

1. On the authorized browser, open **Security → Add device → Create invitation**. Keep the invitation open.
2. On the phone, open FTown in the browser or installed PWA you intend to enroll. Select **Scan QR code** and point the camera at the invitation. **Choose QR image** and pasting the private link also work.
3. Choose **Prepare device**, **Use existing workspace passkey**, and **Confirm with passkey**. The phone needs access to a passkey for the same workspace account.
4. Compare the code on both devices. On the inviting browser, check the device name, select **Codes match · Approve**, and confirm with your passkey. The phone generates its own installation key and receives approval on the writer’s signed roster.

If the phone still shows **Check approval**, look at the inviting browser. **Device approved** means the writer recorded the phone. Return to the same phone app while the writer is online to collect its signed receipt. The app resumes this check when it returns to the foreground. If the invitation or receipt has expired, create a fresh invitation for the same phone app and workspace account, compare the new code and approve it. The writer can return a new receipt for the existing installation without adding a second device or replacing its keys.

To remove this browser’s authority to invite devices, run `ftown workspace browser-devices revoke-enrollment <endpoint-id>` on the writer. To enroll the first browser or create a different account, use the writer invitation flow below.

## Pair a browser profile or installed workspace app

On the writer, authorize the HTTPS dashboard origin with the offline recovery kit. The command lists any enrolled peers whose support for the updated delegation still needs confirmation. Start application bridges with the same dashboard origin and with public workspace rendezvous enabled.

```sh
ftown workspace browser-devices authorize --origin https://ftown.ia.br --recovery-kit /private/path/ftown-recovery.json
ftown invite --role browser --qr /private/path/ftown-pair.svg
```

1. Open the private link in the browser profile you want to enroll. For an installed iPhone app, add the workspace connect page to the Home Screen, open it there and paste the invitation. Give the installation a recognizable name.
2. Choose **Prepare device**. Select an existing workspace passkey to add a device to that account, or create a passkey for a new workspace account. Choose **Confirm with passkey** to prove both the installation key and the account credential.
3. On the writer, run `ftown workspace pending`. Compare the displayed code and review the device, account and prior device count. Key storage and app context are installation-reported labels. Run `ftown approve <invite-id> <comparison>` when they match.
4. After approval, the dashboard finds a reachable bridge in the selected workspace. Choose **Unlock with passkey** when prompted. Returning to an unlocked workspace opens the dashboard automatically. With an updated dashboard and bridge, this installation can reuse the unlock for up to 30 days from the first confirmation. Each bridge still needs a valid signed workspace lease to serve requests. The dashboard automatically connects the other reachable bridges with browser access and retries disconnected computers when it refreshes the roster. Open **Computers** to see their status or retry a connection. An updated bridge accepts the same installation’s unlock after checking its own roster and lease. Bridges that support shared unlocks can use the same confirmation during mixed-version upgrades, with a shorter deadline on older bridges. Sessions from both bridges appear together in the sidebar. Each terminal keeps its connection to the bridge that owns the session. Return to the hosted homepage or open the installed app to reconnect. Existing workspace bookmarks and enrolled device keys continue to work at the same origin. A separate browser profile or standalone app needs its own approved installation. A synced replica can continue serving enrolled devices during its signed lease when the writer goes offline.
5. To revoke one installation, find its endpoint ID and current head with `ftown workspace status`, then run `ftown workspace revoke --head <head> -- <endpoint-id>`. Synced bridges close that device’s live sessions. Other devices on the account have independent keys and grants.

Browser sessions use pinned TLS 1.3 over a scoped encrypted relay and upgrade to a fresh authenticated session over WebRTC when reachable. The dashboard reports the current path. Device keys use native ML-DSA-87 where available or a software signer with its seed wrapped at rest. The browser trusts its OS and the dashboard origin serving the application. That origin can use an installation key and read its open sessions. Self-hosted deployments need the workspace relay namespace, migration `0016_workspace_relay_scope.sql`, and bridge runtimes supporting ML-DSA-87 certificates and the hybrid TLS group.

See the [browser workspace security design](../workspace/security-design.md) for the enrollment, transport and revocation controls.

### A LAN bridge is missing from the hosted dashboard

Use `ftown workspace browser-devices status` to check the hosted browser grant on each signed bridge. A member enrolled on a runtime without native ML-KEM support, such as Node 22, can have working private peer connections and still lack this grant. An explicit `ftown join --lan-only` also leaves it private.

To enable hosted browser access, run the updated bridge under Node 24.22.1 or later in the 24.x series, or Node 26.12.1 and later, with native ML-KEM support. On the affected bridge, create a signed public request:

```sh
ftown workspace browser-devices request-grant bridge-grant.json
```

Copy that file to the workspace writer. On the writer, approve it with the workspace recovery kit:

```sh
ftown workspace browser-devices approve-grant bridge-grant.json --recovery-kit /path/to/ftown-recovery.json
```

Once the signed roster syncs, an enrolled browser can connect to the bridge. Approval advances the workspace generation, so an open browser may ask for its passkey again. Existing bridge and browser identities, sessions, and project data stay in place.

## Connect a standard passkey browser through a private gateway

Choose `ftown init --policy standard` when you want standard WebAuthn access. This mode trusts the origin that serves the dashboard JavaScript. If someone else operates that origin and you need protection from a modified client, use the independently verified strict client. Start the enrollment bridge with `--api-url` set to the stable HTTPS FTown UI origin you use. In a second terminal on that bridge:

```sh
ftown invite --role browser
```

The invitation uses the running bridge’s dashboard origin (normally `https://ftown.ia.br`). To generate a QR code, add `--qr /private/path/ftown-invite.svg`. Open the link on the bridge computer, register a passkey, compare the displayed code and approve on the enrollment bridge. The browser remembers the installation and requires a fresh passkey assertion on unlock. Anyone holding the invitation URL or QR may request enrollment before it expires, so share it privately. FTown generates the QR locally.

For a phone or a different computer, configure a private HTTPS gateway on the bridge before issuing the QR. Use a hostname and certificate the browser trusts, a private IP on that bridge and a matching HTTPS origin:

```sh
export FTOWN_WORKSPACE_BROWSER_ORIGIN=https://studio.example:8443
export FTOWN_WORKSPACE_BROWSER_BIND=192.168.1.15
export FTOWN_WORKSPACE_BROWSER_CERT=/private/path/studio-chain.pem
export FTOWN_WORKSPACE_BROWSER_KEY=/private/path/studio-key.pem
ftown start --api-url https://your-ftown-ui.example
```

Pass `--browser-gateway https://studio.example:8443` when generating the invitation from another shell. Configure each gateway to accept the same dashboard origin. The gateway serves encrypted browser operations and the terminal socket. The dashboard origin continues to serve the UI and owns the WebAuthn passkey. Ordinary ES256 passkeys use classical signatures. The private gateway admits standard browser members. The separately authorized device flow above uses an installation key on every session.

To make an alternate gateway available automatically, set `FTOWN_WORKSPACE_BROWSER_ORIGIN` on that bridge when running `ftown init --policy standard` or `ftown join`, and use the same address when starting the gateway. Unlock the browser once while a bridge with the current roster is reachable. A successful unlock saves the verified bridge identities and their signed gateway addresses in that browser profile. On a later unlock, the browser checks those private addresses and prompts with the same passkey at the same dashboard origin. The alternate needs an unexpired signed lease and a roster at least as current as the one the browser saved. A passkey prompt goes only to the gateway the browser selected for that unlock.

For an existing bridge with an unsigned address, or after its gateway address changes, run this on that bridge while its roster lease is valid:

```sh
ftown workspace browser-bookmark --origin https://your-ftown-ui.example --gateway https://studio.example:8443
```

Transfer the URL through a trusted channel and open it in the enrolled browser profile. The CLI verifies this bridge against its workspace roster. The browser accepts the address only for an endpoint it already learned from a verified workspace unlock. Importing an address therefore works while the writer is asleep if the browser has already seen that bridge in a current roster. If the browser has never learned the alternate, unlock through a known gateway first. Keep the browser connected to the private network or VPN and use a certificate it trusts.

## Network behavior

Peers prefer an established authenticated path, then private TCP on LAN/VPN. Initial signed address hints and private discovery help them find each other after restart. An active same-workspace peer can introduce two others. Where enabled, remote rendezvous exchanges opaque, bounded signaling frames for a direct WebRTC connection. The shared service can observe IPs, timing and opaque channel identifiers. Native commands, replies, terminal data and files stay on authenticated device connections. So does the signed roster, with one exception: a bridge whose lease has ended receives it through the shared relay, signed by the sender and encrypted for that bridge. Authorized browser installations can carry their TLS sessions through the shared relay. If network policy or NAT prevents a direct connection, use a private VPN or restore connectivity. An uncertain write should be checked at the destination before resubmission.

The default TCP ports are 47641 for peer data, 47642 for enrollment/roster synchronization and 47644 for native client control. Configure `FTOWN_PEER_LAN_PORT`, `FTOWN_WORKSPACE_ENROLLMENT_PORT` and `FTOWN_WORKSPACE_NATIVE_PORT` when necessary. Keep listeners on trusted private interfaces. Public rendezvous uses the FTown app host and its workspace-rendezvous database migration. `FTOWN_WORKSPACE_PRESENCE=0` opts out of idle public signaling presence. `--local-only` also disables public signaling for outbound FTown dials.

### When a service goes offline

| Situation | What to expect |
| --- | --- |
| Hosted rendezvous or its database is down | Existing direct links continue. Enrolled peers can reconnect over a reachable private address or through an introduction from a connected peer. New remote dials that need the hosted broker wait for it. |
| Enrollment writer is offline | Bridges can use and forward a currently signed roster. New enrollment, revocation and lease renewal need the writer. |
| A bridge was off until its lease ended | It asks the other bridges for the current signed roster, first on the private network and then through the shared relay, and reconnects by itself. This needs one other bridge with a valid lease; removed bridges get no answer. Until then it serves nothing, and `ftown start` on it says why. With `FTOWN_WORKSPACE_PRESENCE=0` or `--local-only` only the private network is used. |
| Both bridges restart while disconnected from the internet | They can reconnect from persisted private hints or pairwise LAN discovery while their signed authorizations are valid. |
| Web UI host is offline | An installed client serves its bundled UI. A standard browser that saved its workspace shell can reopen it and unlock a reachable private gateway. A first visit needs the web UI host. |
| Networks permit only relayed data | Authorized browser devices use the encrypted relay. For native links, a private VPN can provide the direct route. |

## Revoke, hand off and migrate

Use `ftown workspace status` to find the endpoint and current head, then `ftown workspace revoke --head <head> -- <endpoint-id>` on the enrollment bridge. Connected replicas exchange verifiable roster changes. A partitioned peer may continue using its previously signed authorization until its 24-hour deadline. A known revocation takes effect on existing streams and future requests. An expired replica can request a fresh, signed roster over the restricted sync service. If every replica’s lease has expired, bring the enrollment writer back online or use the documented recovery procedure.

For a planned handoff, run `ftown workspace transfer-out <successor-endpoint-id> <handoff-file>` on the current writer. Use `ftown workspace transfer-in --help` on the successor. The old writer freezes and the successor has its own key. `ftown workspace recover --help` covers permanent loss using the offline root and a reviewed signed checkpoint. Restoring a complete machine image, including all independent trust floors, requires reconciliation with a known-current independent checkpoint.

For an existing account bridge, start with `ftown workspace cutover inspect`. Review the old checkpoint and separately confirm the new workspace root. Stage, approve and commit on each bridge using `ftown workspace cutover --help`. The staged cutover preserves application data and requires fresh enrollment. Use disposable installations to rehearse recovery before moving a fleet.

### Re-enroll a bridge after offline-root recovery

Use this procedure for each existing bridge whose workspace endpoint was revoked by recovery. It keeps the application bridge ID, sessions and project databases. Stop that bridge before staging. On the recovered enrollment bridge, export its current signed checkpoint with `ftown workspace export recovered.json`, run `ftown workspace status` to obtain its workspace ID and head, and create a fresh bridge invitation with `ftown invite --role bridge`. Send the checkpoint and locator to the returning operator through a trusted channel. Share the invitation secret separately.

On the returning bridge, use its existing data directory and compare the workspace ID and head independently:

```sh
ftown workspace reenroll stage "$LOCATOR" --data-dir "$DATA_DIR" \
  --checkpoint recovered.json --expect-workspace "$WORKSPACE_ID" --expect-head "$HEAD"
```

Enter the invitation secret at the prompt. Staging applies the recovered revocation locally and creates fresh device credentials. Compare the displayed code with the enrollment bridge, then approve it there with `ftown approve INVITATION_ID CODE`. Review the stage output on the returning bridge, including the unchanged application bridge ID, retired endpoint, new endpoint and roster head. Activate with its approval digest:

```sh
ftown workspace reenroll commit --data-dir "$DATA_DIR" --approve "$APPROVAL"
ftown workspace status --data-dir "$DATA_DIR"
```

Start the bridge after commit. If activation stops, repeat the same commit command. The startup fence stays active until the approved credentials and the signed roster agree. Keep the original data directory, continuity database and staging directory together for that retry. This procedure accepts a signed recovery from the same workspace and policy, including on bridges previously migrated from a legacy account. Existing authorized devices can use the normal signed roster sync.

Each signed checkpoint must fit the 32 MiB peer transfer limit, including the largest enrollment or handoff envelope. If a generation reaches its record or byte limit, use a planned writer handoff to compact its history. Export the current checkpoint and retain the offline recovery kit before handoff.

The enrollment writer signs a per-generation lease counter for roster and hosted-grant ordering. The signed expiry remains an absolute deadline of at most 24 hours from issuance. A replica can accept a newer signed revocation even when its expiry is earlier. Readers accept earlier checkpoints using their signed expiry for ordering. The first newly issued counter starts above legacy millisecond revisions. Upgrade workspace peers before the writer issues this signed lease format. A writer handoff or root recovery uses a fresh broker namespace.
