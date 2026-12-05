# Run an isolated workspace enrollment writer

Use a dedicated writer for a strict workspace whose application bridge runs sessions under a separate Unix account. The writer serves native device enrollment and signed roster synchronization. Run the trusted-local configuration in [Create and use a bridge-owned workspace](bridge-workspace.md) when you trust every session running under the enrollment account.

## Provision the writer

Create a dedicated non-root Unix account for the writer. Keep its home, data directory, FTown installation, and executable dependencies under trusted operator control. Give the application bridge a different UID with its own data directory and installation. Restrict access to the writer account and its files to trusted operators. Choose a stable private LAN or VPN address that the joining devices and application bridge can reach.

In a terminal under the writer account, set `WRITER_IP` to that address and `RECOVERY_KIT` to a new file on private storage. Use the following commands with the trusted FTown installation:

```sh
WRITER_DATA="$HOME/.ftown/workspace-writer"
WRITER_PORT=47642
install -d -m 0700 "$WRITER_DATA"
ftown init --data-dir "$WRITER_DATA" --policy strict --recovery-kit "$RECOVERY_KIT"
ftown workspace writer --data-dir "$WRITER_DATA" --host "$WRITER_IP" --port "$WRITER_PORT"
```

Store the encrypted recovery kit and its passphrase separately offline. The command records the directory's dedicated writer mode and prints its listen address and workspace ID. Run the same command under a service manager configured to use the writer account for unattended restarts. `SIGTERM` stops a supervised process and `Ctrl-C` stops a foreground process. Keep the writer address and port stable so members can refresh their signed roster at the enrollment address they saved. An offline writer leaves each member with its last signed lease until that lease expires.

## Enroll the application bridge

In a second terminal under the writer account, use `workspace owner` and choose **Add bridge**:

```sh
ftown workspace owner --data-dir "$WRITER_DATA" --host "$WRITER_IP" --port "$WRITER_PORT"
```

In the application bridge account, complete FTown setup and join using the invitation locator. Enter the invitation secret at the prompt:

```sh
ftown join "$LOCATOR"
```

Review the device under **Pending approvals** in the writer terminal. Compare the code with the joining terminal, then enter the invitation ID and the matching code to approve it. Start the application bridge with `ftown start --local-only`. If both accounts share a host, use a different enrollment/sync port for the application bridge, for example `FTOWN_WORKSPACE_ENROLLMENT_PORT=47645 ftown start --local-only`. The application bridge keeps its own enrolled device credentials and can refresh the signed roster from the writer. Workspace membership alone grants the application bridge no authority to approve new members.

## Enroll a native client and manage membership

Choose **Connect client** in the writer terminal to generate the client invitation. On the client, run `ftown client enroll "$LOCATOR"` and enter its secret. Use the same comparison and approval procedure. Run `ftown workspace status --data-dir "$WRITER_DATA"` on the writer to find the application bridge's `bridgeId`. On the client, target that bridge with `ftown client dashboard --bridge-id "$APPLICATION_BRIDGE_ID"`.

For scripted owner operations, run these commands under the writer account with the same data directory:

```sh
ftown invite --role client --data-dir "$WRITER_DATA" --host "$WRITER_IP" --port "$WRITER_PORT"
ftown workspace pending --data-dir "$WRITER_DATA"
ftown approve "$INVITE_ID" "$COMPARISON" --data-dir "$WRITER_DATA"
ftown workspace revoke --head "$HEAD" --data-dir "$WRITER_DATA" -- "$ENDPOINT_ID"
ftown workspace export "$CHECKPOINT" --data-dir "$WRITER_DATA"
```

Use `--role bridge` for an application bridge invitation. Get the endpoint ID and current head for a revocation from `workspace status`. Protect exported checkpoints and preserve the writer's trust and continuity stores. If the writer is lost, follow [writer loss and trust recovery](workspace-cutover.md#writer-loss-and-trust-recovery) with the offline recovery kit and an independently verified checkpoint, then start the replacement with `ftown workspace writer`.

## Serve browser device enrollment

After authorizing the dashboard origin with the recovery kit, add `--browser-relay https://ftown.ia.br` to the dedicated writer command. It publishes scoped invitation grants and serves pairing requests. Application bridges must use workspace rendezvous to serve browser sessions. Start each application bridge with `ftown start --api-url https://ftown.ia.br`. Keep the enrollment listener on its private address for replica sync. Select an application bridge after the browser receives its signed receipt.

See [browser and installed app pairing](bridge-workspace.md#pair-a-browser-profile-or-installed-workspace-app) for the invitation, approval and revocation commands.
