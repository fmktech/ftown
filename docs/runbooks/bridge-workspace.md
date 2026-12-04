# Create and use a bridge-owned workspace

Each workspace has its own signed device roster, project data and discovery scope. You can create a workspace and pair on a private network without a hosted account. One bridge approves new devices. Other bridges verify the roster locally and can keep serving while the enrollment bridge is offline.

## Start and pair

Install a trusted copy of the same FTown release on the participating computers. On the first bridge, run these commands in an owner-controlled terminal:

```sh
ftown init --recovery-kit /path/to/private-offline-storage/ftown-recovery.json
ftown start
```

The strict policy is the default. Keep the recovery kit and its passphrase available separately. In another terminal on that bridge, run `ftown invite`. Run the displayed `ftown join` command on the new bridge and paste the invitation secret when prompted. Compare the confirmation code on both computers. Approve that exact request on the enrollment bridge, then start the new bridge. Invitations expire after ten minutes and admit one identity. `ftown workspace pending` lists pending approvals and `ftown workspace cancel <invite-id>` cancels one.

Use `ftown start --local-only` to limit FTown discovery and data connections to available private paths, including a reachable VPN. Use `ftown bridges --probe --json` to see the authenticated peer, link type and negotiated protection. A direct link can reconnect after both ends restart. Machine reboot preserves project data; terminals depend on the underlying session runtime.

## Connect a strict client

On the enrollment bridge, run `ftown invite --role client`. On the client, use the printed locator with `ftown client enroll`. Approve the matching code on the writer. Then run `ftown client dashboard` on the client and open its private, one-use local URL. The dashboard can list sessions, read their output and queue a message on the selected bridge. `--bridge-id` chooses another enrolled bridge. The local browser renders bundled assets. The FTown process handles mutual post-quantum TLS and the enrolled key. Protect the local OS account and private client directory.

The security of the first installer depends on its source, including the verifier and trusted release key. Use an independently verified distribution for a strict deployment. Passing integration tests does not authenticate a package downloaded from a registry. The [offline release verifier](../../scripts/release/verify-native-client.mjs) checks the independently pinned release key, minimum revision, platform and artifact digest.

## Connect an ordinary browser

Choose `ftown init --policy standard` when you want standard WebAuthn access. Start the enrollment bridge with `--api-url` set to the stable HTTPS FTown UI origin you use. In a second terminal on that bridge:

```sh
ftown invite --role browser --origin https://your-ftown-ui.example --qr /private/path/ftown-invite.svg
```

Open the link on the bridge computer, register a passkey, compare the displayed code and approve on the enrollment bridge. The browser remembers the installation and requires a fresh passkey assertion on unlock. Anyone holding the invitation URL or QR may request enrollment before it expires, so share it privately. FTown generates the QR locally.

For a phone or a different computer, configure a private HTTPS gateway on the bridge before issuing the QR. Use a hostname and certificate the browser trusts, a private IP on that bridge and a matching HTTPS origin:

```sh
export FTOWN_WORKSPACE_BROWSER_ORIGIN=https://studio.example:8443
export FTOWN_WORKSPACE_BROWSER_BIND=192.168.1.15
export FTOWN_WORKSPACE_BROWSER_CERT=/private/path/studio-chain.pem
export FTOWN_WORKSPACE_BROWSER_KEY=/private/path/studio-key.pem
ftown start --api-url https://your-ftown-ui.example
```

Pass `--browser-gateway https://studio.example:8443` when generating the invitation from another shell. The UI keeps the same WebAuthn relying party as the bridge changes addresses. The gateway admits the encrypted browser protocol and terminal socket from that UI origin. It serves neither the dashboard assets nor the bridge's general administration API. A browser unable to resolve or privately route to that gateway needs a working LAN/VPN or a reachable new invitation target. Ordinary ES256 passkeys use classical signatures. A strict workspace enforces the native credential at the destination.

## Network behavior

Peers prefer an established authenticated path, then private TCP on LAN/VPN. Initial signed address hints and private discovery help them find each other after restart. An active same-workspace peer can introduce two others. Where enabled, remote rendezvous exchanges opaque, bounded signaling frames for a direct WebRTC connection. The shared service can observe IPs, timing and opaque channel identifiers. Commands, replies, terminal data, rosters and files stay on authenticated device connections. If network policy or NAT prevents a direct connection, use a private VPN or restore connectivity. An uncertain write should be checked at the destination before resubmission.

The default TCP ports are 47641 for peer data, 47642 for enrollment/roster synchronization and 47644 for native client control. Configure `FTOWN_PEER_LAN_PORT`, `FTOWN_WORKSPACE_ENROLLMENT_PORT` and `FTOWN_WORKSPACE_NATIVE_PORT` when necessary. Keep listeners on trusted private interfaces. Public rendezvous uses the FTown app host and its workspace-rendezvous database migration. `FTOWN_WORKSPACE_PRESENCE=0` opts out of idle public signaling presence. `--local-only` also disables public signaling for outbound FTown dials.

## Revoke, hand off and migrate

Use `ftown workspace status` to find the endpoint and current head, then `ftown workspace revoke <endpoint-id> --head <head>` on the enrollment bridge. Connected replicas exchange verifiable roster changes. A partitioned peer may continue using its previously signed authorization until its 24-hour deadline. A known revocation takes effect on existing streams and future requests. An expired replica can request a fresh, signed roster over the restricted sync service.

Use `ftown workspace transfer-out --help` and `transfer-in --help` for a planned handoff. The old writer freezes and the successor has its own key. `ftown workspace recover --help` covers permanent loss using the offline root and a reviewed signed checkpoint. Restoring a complete machine image, including all independent trust floors, requires reconciliation with a known-current independent checkpoint.

For an existing account bridge, start with `ftown workspace cutover inspect`. Review the old checkpoint and separately confirm the new workspace root. Stage, approve and commit on each bridge using `ftown workspace cutover --help`. The staged cutover preserves application data and requires fresh enrollment. Use disposable installations to rehearse recovery before moving a fleet.
