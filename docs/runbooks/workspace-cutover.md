# Account-v2 to workspace-v3 cutover

Cut over one bridge at a time, starting with the enrollment bridge. Each bridge keeps its existing data directory and application bridge ID. Its workspace endpoint, signing and transport keys are generated independently. Existing account devices, passkeys and peer pins do not grant workspace access. Enroll every bridge, native client and eligible browser individually.

## Import work into a freshly enrolled bridge

If you renamed the old `~/.ftown` and already initialized or joined a workspace in a fresh one, use the local data import. Keep the old folder and stop both bridge processes. Leave tmux running if the sessions should reattach on the same computer. With the default destination, run:

```sh
ftown migrate --from "$HOME/.ftown-old" --dry-run
ftown migrate --from "$HOME/.ftown-old"
ftown start
```

Use the actual backup folder name. A backup container with one immediate child holding the old home (including a hidden `.ftown`) is also supported. If several backups are present, select the one you want with `--from`. The command also accepts an old custom bridge data directory. For a custom destination, add `--data-dir /path/to/new/data` to both migration commands and to startup.

The import preserves session IDs, ancestry, terminal logs, inboxes, archive history, and hosted boards with tickets and discussions. Existing destination sessions, tombstones and session registry mappings take precedence. A conflicting project name or ID stops the import before publication. Repeating the command skips previously imported projects. If publication was interrupted, repeat the same command to finish it.

The destination keeps its enrollment, bridge ID, paired devices, provider credentials and local setup. Working directories, git worktrees and provider-native transcripts stay at their existing filesystem paths. The next start uses the normal tmux reattach or harness resume behavior for sessions saved as running. Local bridge references are rebound to the destination. References to other computers keep those computers’ original bridge IDs, which matters if those computers also enrolled with new identities.

## Before staging

1. Rehearse with two disposable bridges and copies of representative projects, tickets and sessions. Verify the release and use the workspace-capable build on all pilot devices. Test the writer-loss procedure with a disposable recovery kit.
2. Record each bridge's application ID, data directory and the accounts, projects and sessions it hosts. Stop the bridge and suspend its service manager, automatic restarts and updates. Keep it stopped through activation. Quiesce project moves and other operations that write the stores. A native bridge lock excludes a running or competing bridge during each mutation.
3. Take an owner-only offline backup of the data directory and any separately located session registry or project files. With the default installation, the session registry is in `~/.ftown`. Confirm that the backup can be opened. Also retain a separate copy of the verified account ledger and account head from the trusted account owner.
4. Review the local state. Compare the complete account ID and head with the trusted account owner over an independent channel. Resolve differences in the legacy account before attempting cutover.

```sh
ftown workspace cutover inspect --data-dir "$DATA_DIR"
```

The command refuses corrupt, missing or unrecognized source trust, unresolved ledger divergence, revoked or unlisted bridges, and mixed trust state. Keep the original files and investigate any refusal. Use the exact existing data directory for every command.

## Stage and activate the enrollment bridge

Set `LEGACY_ACCOUNT` and `LEGACY_HEAD` to the independently checked values. Select `strict` for verified native clients or explicitly choose `standard` if ordinary-browser enrollment is required. Create the encrypted recovery kit outside the bridge data directory. Use an owner-only passphrase file and store the kit and passphrase separately offline.

```sh
ftown workspace cutover stage-init --data-dir "$DATA_DIR" \
  --expect-account "$LEGACY_ACCOUNT" --expect-head "$LEGACY_HEAD" \
  --policy strict --recovery-kit "$KIT" --passphrase-file "$PASSPHRASE_FILE"
```

Review the returned application bridge ID, legacy tuple and new workspace ID, policy, endpoint ID, generation, revision and head. Have the owner confirm those values and the `approval` hash over a separate trusted channel. Preserve that approval with the bridge inventory. Before activating the pilot, retain the kit and verify its recovery procedure with disposable rehearsal material.

```sh
ftown workspace cutover commit --data-dir "$DATA_DIR" --approve "$APPROVAL"
ftown workspace cutover inspect --data-dir "$DATA_DIR"
ftown start --data-dir "$DATA_DIR" --local-only
```

The activation records the approved legacy checkpoint and v3 enrollment together. The old account's local credentials and ledger are preserved in the owner-only `.workspace-cutover-v3/legacy` archive. The signed receipt at `bridge-instance.sqlite` fences legacy startup. Keep it and the `.workspace-cutover-v3` directory with the backup. Use approved workspace-capable builds for restarts, repairs and upgrades of the migrated store.

## Re-enroll each additional bridge

On the enrollment bridge, issue a fresh bridge invitation and share the locator and its secret with the intended operator. Confirm the workspace ID and enrollment bridge separately. Keep the invitation secret in an owner-only file on the joining bridge. On that bridge, repeat the inventory, shutdown, backup and legacy-head verification steps.

```sh
ftown invite --data-dir "$WRITER_DATA_DIR" --role bridge --host "$WRITER_IP"
ftown workspace cutover stage-join "$LOCATOR" --data-dir "$DATA_DIR" \
  --expect-account "$LEGACY_ACCOUNT" --expect-head "$LEGACY_HEAD" \
  --expect-workspace "$WORKSPACE_ID" --secret-file "$INVITE_SECRET_FILE"
```

Compare the pending code via the intended joining device and the writer's pending list. Review the pending bridge identity and approve the exact request on the writer. A joined bridge still needs a separately reviewed cutover approval.

```sh
ftown workspace pending --data-dir "$WRITER_DATA_DIR"
ftown approve "$INVITE_ID" "$COMPARISON" --data-dir "$WRITER_DATA_DIR"
ftown workspace cutover commit --data-dir "$DATA_DIR" --approve "$APPROVAL"
ftown start --data-dir "$DATA_DIR" --local-only
```

On both bridges, confirm workspace membership and list the existing projects, tickets and sessions by their original IDs. Verify board access through the existing home bridge and check that an independently enrolled native client can reconnect. Repeat for the approved fleet. Keep unconverted or retired bridges stopped or isolated and retire remaining account-v2 credentials through the account owner's existing controls once the fleet is verified. Enroll browsers only if the selected policy permits them.

## Interrupted staging or activation

- `legacy` or `staging` means the original account trust is still in place. Retry a stage operation with the same reviewed inputs. If initialization stopped after writing the encrypted kit but before establishing a signed workspace checkpoint, preserve that kit, abort the stage, and start a fresh stage with a new kit path. For a joined or partially joined bridge, confirm on the writer whether enrollment was approved, then revoke that endpoint or cancel its pending invitation before abandoning it. Use `ftown workspace cutover abort --data-dir "$DATA_DIR" --expect-head "$LEGACY_HEAD"` to archive the stage. The archive retains any credentials and stays private.
- `staged` means activation has yet to be approved. If the legacy head changed, abort the stage and review the current legacy checkpoint before restaging. If the workspace lease expired, repeat the stage command to refresh it, then review the activation approval again.
- `interrupted` means the durable activation fence is in place. Retry `commit` with the original approval. The command resumes recognized file moves and refuses unexpected files. Keep both stores offline if anything is missing or conflicts. Preserve the cutover receipt, staged files, archive and storage directories while resolving the interruption.
- `committed` means the activation finished. Keep the continuity store, workspace trust database and cutover receipt during restore. For a compatibility problem, use a verified workspace-capable recovery build with the existing data directory. A pre-cutover backup belongs in isolated verification storage after activation.

## Writer loss and trust recovery

Regularly export signed checkpoints from the enrollment bridge. Record their workspace ID, generation, revision and full head separately and protect the recovery kit offline. Back up `workspace-v3/trust.sqlite`, `security/workspace-continuity.sqlite`, the signed cutover receipt, the cutover directory and the bridge credentials from a quiesced bridge. The continuity database records the accepted high-water checkpoint and must survive a trust-database replacement. Keep the newest independently verified checkpoint and continuity store available separately from general backups.

```sh
ftown workspace status --data-dir "$WRITER_DATA_DIR"
ftown workspace export "$CHECKPOINT" --data-dir "$WRITER_DATA_DIR"
```

For writer loss, isolate the previous writer and stop the selected replacement. Verify the latest known checkpoint against the owner's independent record. For a migrated replacement with a missing trust database, retain its continuity database and cutover receipt and point recovery at the same data directory. Have the owner approve the exact checkpoint tuple and verify the effects on the surviving roster before operating the kit.

```sh
ftown workspace recover --data-dir "$DATA_DIR" \
  --recovery-kit "$KIT" --passphrase-file "$PASSPHRASE_FILE" \
  --checkpoint "$CHECKPOINT" --expect-workspace "$WORKSPACE_ID" \
  --expect-generation "$GENERATION" --expect-revision "$REVISION" --expect-head "$HEAD"
```

Recovery advances the workspace generation and revokes the old grants for other devices. Start the replacement, verify its checkpoint and export it immediately. Clients that lost membership need fresh invitations and independent approvals. Previously migrated bridges can rotate their revoked endpoint in place while keeping sessions and project data. Stop each returning bridge and follow the [workspace re-enrollment procedure](bridge-workspace.md#re-enroll-a-bridge-after-offline-root-recovery). If the kit, checkpoint or retained continuity cannot be verified, preserve the application storage and stop for owner-led recovery. A complete restore of all trust files can also restore their previous high-water state. Compare every restore with the separately retained approved checkpoint before allowing network access.
