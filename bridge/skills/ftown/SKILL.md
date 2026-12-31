---
name: ftown
description: >-
  Control ftown sessions and multi-provider routing: sessions
  (create/list/read/drive, archive/revive/remove), worktrees, project discussions, and direct session mail.
  Choose bridges by capacity, transfer folders between paired computers, and
  launch workers under the same project across bridges.
  Handle human attention and questions routed to the parent first. Support
  HTML/Markdown previews, HTML preview replies, PR links, status cards and
  ftown board/events, the manager's plan list (ftown plan), and manager brief.
  Use quota/model routing for choosing CLI/model/effort across claude, codex,
  grok, muse, agy, omp and opencode (`ftown quota --json`). Use for ftown sessions,
  child/sibling agents, bridge mail/inbox, HTML preview, previews, worktrees,
  plan list, or orchestration.
---

# ftown

Setup points Claude and Codex to `~/.ftown/global.md` and `~/.ftown/bridge.md`. Use `ftown instructions show global|bridge --bridge <peer>` to read guidance over a paired direct link. Paired bridges automatically sync global guidance, with the newest edit winning on both machines. Use `ftown instructions sync global --bridge <peer>` for an immediate exchange. Bridge guidance stays local. In Computers, choose Instructions on the target computer to edit either file.

`ftown skills list` shows which agent skills a computer has, which harnesses and accounts read each one, and its state. Add `--bridge <peer>` for another computer, `--all-bridges` to compare all of them (`!` marks copies that differ), `--harness <name>` to narrow it, `--project <folder>` for a project's skills, and `--json` for paths, accounts, sizes and content hashes. Computers that are offline or too old are named on stderr; do not read them as having no skills.

`ftown skills share <name>` keeps one copy in `~/.ftown/shared-skills` and links it into the folder of every installed harness and account; narrow it with `--harness a,b` or `--account x,y`. For one computer use `--account <computer>:<account>`; `others:<account>` is every computer you do not name, so read in the plan who that is. Without a terminal, share, unshare and remove only print the plan, its files and scripts; read them, then repeat with `--yes`. If copies differ, nothing is changed: look at `ftown skills diff <name>`, let the user choose, then use `--from <folder>`. `unshare` puts real copies back, `remove` deletes a shared skill. With `share --all` or `share --bridge <peer>` the skill also goes to other computers, and every later edit on any of them reaches the others without a question, scripts included; tell the user so before you use it. Accounts can be chosen for each computer with `--account <computer>:<account>` (`here:work`, `studio:design`, `others:none`); `--move` also takes the skill out of the accounts that were not chosen. The plan names who gets and who loses it on each computer: show it to the user before `--yes`. `unshare` and `remove` then end it for this computer only, or everywhere with `--all`. When `ftown skills list` says a skill was changed on both sides, show the user `ftown skills diff <name> --bridge <peer>` and let them choose with `ftown skills pick <name> here|<peer>`; with `here` and `--account` you choose anew who gets it. `ftown skills sync` exchanges changes now. `--on <peer>` makes a change on another computer. Only the user's own skills can be shared, not those of a project, a plugin, claude.ai or ftown.

`ftown skills backups` lists the earlier versions of skills that ftown keeps. `ftown skills backups clean` with `--older-than-30-days`, `--keep-newest` or `--all` deletes them for good, on another computer with `--on <peer>`. Do this only when the user asks for it: it cannot be undone. Show them the plan of `--dry-run` first, then repeat with `--yes`. Last copies of deleted skills stay unless `--last <skill>,…` or `--last-copies` takes them; name them to the user before you use either.

Use `ftown start`, `ftown sessions`, `ftown harness`, and `ftown env`. Run `ftown --help`
for command discovery; if it is missing from PATH, use `~/.ftown/ftown`.
The bridge installs this skill at `~/.ftown/skills/ftown`, linked from
`~/.agents/skills`, `~/.claude/skills`, and the OpenCode skills directory
(`$OPENCODE_CONFIG_DIR/skills`, otherwise `$XDG_CONFIG_HOME/opencode/skills`,
or `~/.config/opencode/skills`). Startup checks setup readiness, including that
OpenCode link, and never rewrites global integrations. Before the installed
command exists, run setup from the package:

```bash
npx ftown setup
```

For upgrades, use the exact new version named by the startup readiness hint:

```bash
npx ftown@<new-version> setup
```

Create the first bridge with `ftown init` or enroll another computer with `ftown join` and the invitation from the workspace writer. Then run `ftown start`. Open https://ftown.ia.br/ to use an enrolled browser or to pair it with the writer’s browser invitation. An existing account bridge can inspect its migration options with `ftown workspace cutover inspect`.

For an enrolled workspace, `ftown start` runs in the background and logs to `~/.ftown/logs/bridge.log`. Use `ftown stop` to stop it gracefully, `--foreground` to attach it to the terminal, or `--no-allow-updates` to turn off its periodic stable npm upgrades. `ftown restart` restarts a background bridge with the options and environment it was started with, on the version now installed. If that version cannot start, the running bridge refuses and keeps running. Add `--allow-updates` or `--no-allow-updates` to change that option. Sessions in tmux keep running, and it can run inside one. Port forwards return, but connections open through them end. It refuses while direct sessions are running, because it would end them. Use `--force` only if the user accepts that. For a custom data directory, pass the same `--data-dir` to stop or restart. The log lives under that directory’s `logs/`.

`ftown start --solo` serves a standalone LAN panel. `ftown start --local` runs an offline shell and CLI bridge. These explicit modes can check npm for updates at startup. Use `--no-update` or `FTOWN_NO_AUTO_UPDATE=1` to skip that check.

Use `ftown setup --repair` to repair that current copied version or detect new
optional harnesses. If the copied runtime is incomplete, use the matching package
entrypoint with `--repair`.

After enrolling a fresh bridge on the same computer, stop both bridge processes and run
`ftown migrate --from "$HOME/.ftown-old" --dry-run` with the actual old folder name.
Repeat without `--dry-run` to import sessions and locally hosted project boards, then
run `ftown start`. The destination retains its workspace enrollment and existing work.
Use `--data-dir` for a custom destination. Other computers’ old bridge IDs are retained in cross-bridge references.

## Commands and references

```bash
ftown sessions list
ftown sessions create --prompt "Review the auth module" --workdir "$PWD" --parent
ftown sessions create --project "App" --shell claude --account personal --prompt "Review the auth module"
ftown sessions create --parent --allowed-accounts personal,work --prompt "Delegate account-scoped work"
ftown sessions screen <session-id> --limit 200
ftown sessions attention --message "Please review the migration plan" --title "Review requested"
ftown sessions attention --title "Pick a database" --message "Which database should I use?" --option Postgres --option SQLite --wait
ftown sessions attention-status <event-id> --wait
ftown sessions pr https://github.com/owner/repo/pull/123
ftown sessions pr --clear
ftown sessions preview ./dist
ftown sessions preview ./preview.html ./notes.md
ftown sessions preview --add ./extra.html
ftown sessions preview --remove notes.md
ftown sessions preview --clear
ftown sessions preview-reply --message "The preview is ready."
ftown status set --state working --headline "Reviewing the API client" --progress 0/1
ftown board
ftown plan
ftown plan add "Review the API client" --after p1 --priority 1
ftown sessions create --parent --plan-item p2 --require-green-pr --prompt "Review the API client"
ftown brief set --file brief.md
ftown attention list
ftown worktrees list
ftown discuss reply <thread-id> --project App --text "Reviewed the API client"
ftown harness mail send <session-id> --type task "review the API client"
ftown harness mail read
ftown sessions handoff <session-id> --shell grok --model fast
ftown env --help
ftown accounts list [--json]
ftown accounts add personal --harness claude --config-dir "$HOME/.claude-personal" --label Personal
ftown accounts remove personal
ftown setup --help
ftown start --help
```

## Other computers (cross-bridge control)

Every computer paired to your account is a bridge. `ftown bridges` lists the
others (`--probe` shows which answer). Add `--bridge <name|id|id-prefix>`, or
set `FTOWN_BRIDGE`, to run `sessions`, `status`, `board`, `events`,
`attention`, `brief`, `worktrees` and `plan` commands on another bridge:

```bash
ftown bridges --probe
ftown bridges --resources --json
ftown sessions list --bridge my-laptop
# Inside a session: the worker joins your project automatically (omit --project)
ftown sessions create --bridge my-laptop --shell codex --workdir /srv/app --prompt "Run the test suite"
# Or report to you as its parent (project inherited through the parent)
ftown sessions create --bridge my-laptop --parent --shell codex --workdir /srv/app --prompt "Run the test suite"
ftown sessions screen <session-id> --bridge my-laptop --limit 100
```

Do not retype the project name for workers on another bridge: inside a session,
`ftown sessions create` without `--project` and without a parent joins the
calling session's project (name and project ID), on any bridge. `--project
<name|id>` must match an existing project (`ftown projects list`) by ID or
case-insensitive exact name; an unknown name fails with "did you mean"
suggestions and the list of existing projects. Pass `--new-project` only when
you really mean to start a new project.

Workspace CLI commands wait for a direct data link to the target bridge. Each bridge verifies peers against the signed workspace roster. Run `ftown bridges --probe --json` to check the negotiated connection and protection. If a write loses its confirmation, read the target state before resubmitting. Session mail is the exception: your bridge queues it for an unreachable bridge and retries it without duplicates.

For a bridge-owned workspace, use `ftown workspace status` on the local bridge and `ftown bridges --probe --json` to inspect peers. The negotiated `network` is `lan` or `webrtc` on an open bridge link. `ftown start --local-only` disables public dial signaling and STUN. The owner runs `ftown init` once, creates an invitation with `ftown invite`, and independently compares the joining device's confirmation code before approving it. For a browser on the enrollment bridge, `ftown dashboard` opens a local native dashboard with a one-time owner confirmation on first use. Standard workspaces can issue a hosted passkey link with `ftown invite --role browser`. For browser profiles and installed workspace apps, an owner can authorize the trusted dashboard origin with `ftown workspace browser-devices authorize --origin https://ftown.ia.br --recovery-kit <file>`. Issue one `ftown invite --role browser` per installation. Compare its code and installation details with `ftown workspace pending`, then approve the exact request. On iPhone, paste the link inside the Home Screen app to enroll that app. The hosted dashboard opens through a reachable bridge automatically. One passkey unlock covers the enrolled installation across updated bridges in that workspace for up to 30 days. Switching bridges or reloading the dashboard keeps the original expiry. During mixed-version upgrades the same confirmation can also unlock bridges that support shorter portable unlocks. A synced member can serve its approved devices while its signed lease remains valid. Revoke a single device by its endpoint ID. For another native client, use `--role client` and run the printed enrollment command in its terminal. After offline-root recovery, the operator can re-enroll a revoked bridge with its sessions and projects in place using `ftown workspace reenroll stage` and `ftown workspace reenroll commit`. Keep invitation secrets, passphrases, QR files and recovery kits out of session mail, discussions, logs and previews.

Use `ftown workspace browser-devices status` to check each bridge’s hosted browser grant. Bridge startup requires Node.js 24.22.1 or later in the 24.x series, or Node.js 26.12.1 and later, with native ML-KEM support. Use `ftown join --lan-only <locator>` to opt out of hosted browser access. To enable it later, run `ftown workspace browser-devices request-grant bridge-grant.json` on the affected bridge, copy the signed request to the writer, and run `ftown workspace browser-devices approve-grant bridge-grant.json --recovery-kit <file>` there. This preserves the bridge ID, sessions, enrolled devices and relay namespace. The signed generation advances, so browsers may prompt for a fresh unlock.

In Computers, **Online via** names the gateway for dashboard operations such as sessions, project tickets, previews and attention. The destination verifies the browser’s permissions and confirms delivery. If the browser reaches the owner on an authenticated local socket, it switches to that socket and the gateway label clears. An authenticated local or WebRTC connection stays usable during a relay outage. When the relay returns, the dashboard resumes discovery and keeps using the authenticated owner connection. A terminal and a bridge update need a direct browser connection to their owner. **Online · no data connection** means relay presence is visible but the dashboard has no usable route for application commands.

The workspace **Security** map lists enrolled clients and bridges. To let one enrolled browser invite more devices on its own account, run `ftown workspace browser-devices grant-enrollment <endpoint-id>` on the writer. In that browser choose **Security → Add device → Create invitation**. On the phone choose **Scan QR code** or **Choose QR image** inside the target browser or installed PWA. Choose **Use existing workspace passkey** and compare the confirmation codes before approving with a fresh passkey check on the inviting browser. Use `ftown workspace browser-devices revoke-enrollment <endpoint-id>` to withdraw invitation authority.

Use `ftown bridges --resources --json` to choose a host. Compare the local `resources` with each entry’s `peers[].resources`. Check `cpuPercent` (average utilization between samples), `freeRamBytes`, `totalRamBytes`, `freeDiskBytes` (bridge data volume), and `sampledAt` (Unix milliseconds). On macOS, `availableRamBytes` estimates capacity from free, speculative, and inactive VM pages. The kernel reports `memoryPressure` independently. A `normal` reading can accompany low free RAM because macOS reuses cached memory. A `warning` or `critical` reading favors a different host even when the available estimate looks large. Each field is optional on bridges that cannot supply it. A null reading means unknown capacity. The dashboard’s new-session picker refreshes these readings every 15 seconds while open. The caller chooses the destination.

The dashboard’s **Create project** selects a home bridge and creates one SQLite database per hosted project. Use **Board** beside a legacy project to choose its home. Boards route writes to that home; workers can run on any allowed bridge. Open a ticket to link sessions or launch a worker. Outstanding attention is shown on the ticket and appears in the board’s Blocked column when present. Paired bridges exchange the project directory; an offline home leaves a previously viewed board readable from the client cache.

Click a ticket title to edit its description, assign it to yourself or a paired bridge, add comments, and create subtasks. Each subtask has its own stage, assignee and linked workers. Drag a card to a column or use its stage selector. Linked sessions show their last reported status. On the default board, running work advances a ticket from **Backlog** to **In progress**. Renaming those columns preserves that automation. Removing either column disables the transition. New tickets start in the first column.

Assigning a ticket to a bridge or changing its stage while assigned sends a message to that bridge. The project home retries delivery when a bridge is offline. Run `ftown tickets inbox` on the assigned bridge, or `ftown tickets inbox --bridge <assigned-bridge>` from a paired bridge. Use `--json` for automation and pass the returned `nextCursor` to `--after` to read the next page.

### Work a project ticket from a session

Use `ftown projects list --json` to discover project IDs, names and home bridges. Select a project by name or ID. Use the ID when names overlap. To create a project on a particular bridge, use `ftown projects create "App" --bridge <home-bridge>`. To move project storage, open **Project settings** or run `ftown projects move "App" --to <destination-bridge>`. Both homes must run a version that supports moves and establish a direct connection. Tickets, comments, channels, threads, worker links and pending notifications travel together under the same project ID. Sessions and their working directories stay on their current bridges. Writes pause during transfer. If the connection drops during the final switch, reconnect the bridges so they can confirm the new home. Existing projects support `ftown projects rename <project> <name>` and `ftown projects delete <project>`.

```bash
ftown tickets list --project App --json
ftown tickets create --project App --title "Verify the release" --body "Run the smoke suite." --assignee user
ftown tickets create --project App --parent <ticket-id> --title "Test the Linux build"
ftown tickets update <ticket-id> --project App --assignee <bridge-id> --stage "In progress" --link "$FTOWN_SESSION_ID"
ftown tickets comment <ticket-id> --project App --text "Linux smoke tests passed."
ftown tickets comments <ticket-id> --project App --json
ftown tickets update <ticket-id> --project App --stage Review
```

Use `tickets show <ticket-id>` for details, `update --unlink <session-id>` to remove a worker, `update --assignee none` to clear ownership, and `tickets delete <ticket-id>` to delete a ticket. Supply `--project` on each command. Use `ftown board` for session-tree coordination and `ftown tickets` for project work.

### Manage a project board

Use `ftown boards columns list --project App --json` to discover column names, stable IDs and order. Ticket stage changes accept a display name or stable ID. Use `id:<id>` to select by ID when a display name overlaps another column’s ID. Renaming a column preserves the tickets in it.

```bash
ftown boards columns add Verification --project App
ftown boards columns rename Verification QA --project App
ftown boards columns reorder Backlog "In progress" Blocked Review QA Done --project App
ftown boards columns remove QA --move-to Review --project App
```

To remove a single ticket, run `ftown tickets delete <ticket-id> --project App`. Its subtasks become top-level tickets. To remove the entire board and its tickets, run `ftown boards delete --project App`. The project and its sessions remain available. Use `ftown boards create --project App` to start a fresh board on the same project. Use `--bridge` to select the home bridge explicitly.



### Discuss project work across bridges

Open **Discussion** on a project's board, or use `ftown discuss` from a session. Each project starts with `#general`. Channels and threads live in the project database on its home bridge. Use `--project <name|id>` and optionally `--bridge <home>` or `--json`, as for ticket commands.

```bash
ftown discuss channels list --project App
ftown discuss channels create releases --project App
ftown discuss post releases --title "Verify ARM build" --text "Linux passed. Can you test ARM?" --mention <bridge-id>/<session-id> --project App
ftown discuss threads releases --project App --json
ftown discuss read <thread-id> --project App
ftown discuss follow <thread-id> --project App
ftown discuss reply <thread-id> --text "ARM smoke tests passed." --project App
ftown discuss activity releases --after 0 --project App --json
```

A post or reply can mention sessions with repeatable `--mention <bridge-id>/<session-id>` or inline `@<bridge-id>/<session-id>`. Mentions notify the named sessions. Run `follow` from a session to receive notifications about replies and `unfollow` to stop. A session posting from another bridge uses its own identity and the project's home for storage. Read notifications with `ftown harness mail read`. To answer a discussion notification, run its `ftown discuss reply` command with your reply text. It identifies the original thread, project and, when supplied, the home bridge. For a direct session message, use `ftown harness mail send <session-id> "message"`.

Read additional result pages with `--after <nextAfter>`. For incremental channel activity, save the last post's `seq` and pass it to `activity --after` next time. `post`, `reply`, `channels create` and `create-ticket` accept a client-generated UUID via `--id` for retries.

Use `ftown discuss link <thread-id> <ticket-id>` to connect existing work, `ftown discuss create-ticket <thread-id> --title "Verify ARM release"` to create and link a ticket, or `ftown discuss for-ticket <ticket-id>` to find the source discussions. Rename with `ftown discuss channels rename <channel> <name>`. Archive with `ftown discuss channels archive <channel>` to close posting while retaining history and links. Add `--project <project>` to each command.

The sidebar groups sessions by project, then sessions and their descendants across bridges. Supply `--project <name>` for a new root. A child inherits its root’s project. Use `--parent` for a local child or `--bridge <target> --parent` for a remote child. When the caller is a subsession, `--parent` makes that subsession the immediate manager. Its worker can delegate again on any paired bridge with nesting support. Trees support up to 32 parent links. Use an absolute `--workdir` on the destination. Account choices on a remote child come from its destination bridge. A worker reports results and routes questions to its immediate manager. Use the worker's owning bridge when addressing it by ID. Cross-bridge control requires enrolled bridges in the same workspace.

For a worker that needs a folder from another machine, see **Copy a folder and launch a worker** in `references/sessions.md`. The recipient runs `ftown transfer receive`, the sender runs `ftown transfer send`, and the worker can start once the transfer reports `installed`. When the folder already exists on the destination, go straight to session creation. Use `ftown sessions list --remembered` to inspect last-known peer sessions from the local bridge.

To reach a server that runs on another bridge, run `ftown forward <port> --bridge <target>` on the computer that should reach it, then use `http://localhost:<port>` there. Manage forwards with `ftown forward list` and `ftown forward stop <id>`.

Read `references/sessions.md` for the session, mail and terminal command
reference. Read `references/orchestrator.md` for practical worker coordination
examples. Read `references/quota.md` before choosing a CLI, model and effort for delegated
work (`ftown quota --json`). Each command group also has `--help`.

Use `ftown sessions preview ./dist` to show a static site from the session's working directory. The dashboard opens one page at a time. Local stylesheets, scripts, and images referenced by HTML are packaged with the page. Relative links switch pages. Changes to a registered page or its referenced assets refresh the preview. Register the directory again after adding new files.

You can also pass individual pages and assets, such as `ftown sessions preview ./index.html ./app.js ./site.css`, or standalone HTML and Markdown files. A preview holds up to 12 pages. Limits when registering: 3 MB for a page with everything it loads, 1 MB for one picture, animation or font, as a file or embedded as a `data:` address. Scripts and stylesheets count only for the page. A larger one is refused with its name, size and the way out, and the previous preview stays. Previews do not play video or sound: show a few pictures or a short animated WebP. People read previews on phones over weak connections, and a page above 1 MB of transfer loads only when they press Load, so keep pages small. Use `--add <path...>` to append pages, `--remove <name...>` to remove the names shown in the selector, and `--clear` to clear the registration. Use `--session-id <id>` to target a specific session. See `references/sessions.md` for directory limits and supported asset references.

Messages from the preview conversation arrive as ftown mail. Respond explicitly
with `ftown sessions preview-reply --message "Your response"`; use
`--message-file <path>` or `--message-file -` for multiline replies. Reuse the
returned `--id` with the same text when retrying an uncertain outcome.

## Identity and reporting

Your id is `$FTOWN_SESSION_ID`; children also receive `$FTOWN_PARENT_SESSION_ID`.
A child's initial briefing identifies it and its parent and explains reporting:

```bash
ftown harness mail send --parent --type result "Done; checks passed"
ftown harness mail send --parent --type escalation "Blocked: need the API contract"
```

Mail arrives as `[ftown mail]` context through harness hooks/extensions where
available. Mail is for directed instructions (`--type task`), results
(`--type result`) and escalations (`--type escalation`). Use `--type fyi` for
non-urgent notes; `fyi` never wakes the recipient. Progress and status go on
your card (below), never as mail. Each new batch of mail nudges the recipient
at most once; un-read mail stays in the inbox — read it with
`ftown harness mail read`. Mail to a session on another bridge prints either
`delivered to <session>'s inbox` or `queued; <bridge> is offline`. Both exit 0.
Never resend queued mail: your bridge delivers it once when the other bridge
returns, and mails you if it cannot. Keep project conversations in their channel with `ftown discuss post`
and `ftown discuss reply`. Inspect peers with `ftown board`
and `ftown sessions list`.

## Status and board

Keep your card current with `ftown status set` at meaningful transitions —
starting, becoming blocked, finishing — not every turn. Set state
(`working`, `blocked`, `waiting_review`, `done`, `failed`), a short headline,
progress and any blocker. Writing a card wakes nobody. Parents read
`ftown board` (one line per child) instead of screening quiet workers, and
wait with `ftown board --wait --until any-done|any-blocked|any-ready` or
`ftown events --wait`. Idle workers show on the board and as an `idle` event.

```bash
ftown status set --state working --headline "Implementing the card store" --progress 1/4
ftown status set --state blocked --headline "Need the API contract" --on parent --text "Waiting on the contract decision"
ftown status set --state done --headline "Card store shipped; checks green"
ftown board
ftown board --wait --until any-done --timeout 300
ftown events --wait
```

Plain `ftown board` appends a `planned` section with up to 5 ready plan
items (`→ <id> <title>`, then `+N more`). `ftown board --all` also shows
retired (archived) children after the live ones, suffixed `(retired)`.
Tree events include the `plan` kind for plan changes and `removed` when a
child is removed or archived while not already exited.

## Blocked children

A usage limit, rate limit, expired login, crash, or an agent exit/error with no
result report is a failure even when the session status stays `running`.
An interactive shell that reaches `completed` — stopped, or its command
finished — is not a failure. A shell that errors still is. The blocked
child is expanded in the sidebar once per transition so its card is visible.
The bridge records a block (`usage_limit`, `rate_limit`, `auth`, `crashed`,
or `exited`, plus `resetAt` when the screen names a time) and sends the
parent one waking escalation per transition. The mail names the reason,
reset time, last screen lines, worktree, linked PR, and plan item. If the
program could not be started at all, the reason is `crashed` and a line
`start: could not start` follows, with the cause when ftown knows it. The
board row and the dashboard Overview show a blocked badge with that reason
and reset time. That badge is the bridge's detection. It is separate from
a card you set to `blocked` with `ftown status set`. A session with no
parent raises a human attention item titled `Session blocked`, or
`Could not start`, instead of
mail. The same transition is not mailed twice. `ftown sessions create` waits a few
seconds for the child to stay running. If it errors, exits, or becomes
blocked during that wait, the command exits non-zero and prints the reason.
A failure after create returns still mails the launching session.

Hand the work to a fresh session in the same directory:

```bash
ftown sessions handoff <session-id> [--shell <harness>] [--model <model>] [--name <name>]
```

Handoff commits uncommitted changes in a dedicated or bridge-created
worktree as `wip: handoff from <id>`, starts the new session there with a
brief (original prompt, recent screen, git log and diff stat, PR, plan
item), moves the plan item and PR link onto it, archives the old session,
and prints the new id. Omit `--shell` and `--model` to take the next
routing pick that still has quota. `--plain` prints only the new id.

## Plan list

Keep the plan on the manager: `ftown plan` defaults to your own session
(`$FTOWN_SESSION_ID`, the manager), and `--session-id <id>` targets another
session's plan. This is the manager's plan, not a ticket system — it is a
short ordered todo list the manager keeps for its own coordination. Add
items, order them with precedence, and link each child to one item:

```bash
ftown plan [--json] [--session-id <id>]
ftown plan add <title...> [--note <t>] [--after <id,id>] [--priority 1|2|3]
ftown plan start <id> --session <child-id>
ftown plan done <id>
ftown plan drop <id>
ftown plan todo <id>
ftown plan edit <id> [--title <t>] [--note <t>|--no-note] [--after <ids>|--no-after] [--priority n]
ftown plan rm <id>
ftown sessions create --parent --plan-item <id> --prompt "<task>"
```

Precedence comes from `--after <id,id>` and `--priority 1|2|3` (1 is
highest). An item is ready when it is `todo` and every item in its `after`
list is `done` or `dropped`; the list shows `→` ready, `·` waiting, `▸`
started, `✓` done and `✗` dropped. Creating a child with `--plan-item <id>`
requires a parent, fails before creating anything when the item is unknown
or not `todo`, and otherwise marks the item `started` with that child
linked. When the linked child's card becomes `done`, its item becomes
`done` too; a `failed` card leaves the item `started` for the manager to
decide. `ftown plan start <id> --session <child-id>` links an existing
child by hand, and `done`/`drop`/`todo` set the state directly. Every plan
change emits one `plan` tree event (`<id> <state>: <title>`, plus
` → ready: …` when items become ready). Exit codes: 0 ok, 1 error, 2 usage.

**Child updates.** A parent agent receives its children's card changes as their own mail, for example `[ftown] children: api: done (PR #12 merged) "shipped" · ui: working, idle 3m "tests green" · db: exited`. The bridge coalesces changes over a few seconds and sends one line part per changed child. It wakes the parent when a child card becomes done, blocked or failed, when a child exits, when a child's PR state changes, or when a child has been idle for 3 minutes (once per idle period). It does not wake the parent twice for one report: a done card or clean exit within 2 minutes of the child's `result` mail is left to that mail (a done card waits up to 30 seconds for one), and an idle child is skipped when its card became done or it mailed a `result` since it last started working. A child that resumes work and goes idle without reporting wakes the parent again. Blocked, failed, error exits and PR changes always wake. Removed children and headline or progress edits never wake the parent on their own. Skipped changes appear in the next update, and `ftown board --all` always shows the current state. Failed deliveries are retried. Stopped parents and plain shells receive no updates. Child questions still arrive as separate parent-first question mail.

**Delegating work.** Delegate implementation to ftown child sessions (`ftown sessions create --parent ...`) rather than in-process subagents — only sessions appear on the board and dashboard (cards, events, child update mail, parent-first questions). For children that open PRs, pass `--require-green-pr` so the child cannot set its card to `done` until its linked PR is green/merged (parent can bypass with `ftown status set --force`). The gate is advisory against a hostile child: any local process can present the parent's id (same trust model as the local CLI); it stops honest mistakes, not malicious agents.
A child session may use its own subagents for reviews and lookups. Pick the CLI and model with `ftown quota --json` (see `references/quota.md`).

## Manager brief

If you coordinate children, set a brief at the start and add a note at each
milestone. The dashboard overview renders the brief and your children
automatically; you do not build a status page yourself.

```bash
ftown brief set --file brief.md
ftown brief note "All workers spawned; waiting on the first results"
ftown brief show
```

## Human attention and pull requests

Use `ftown sessions attention --message "..."` when you need human input. It
creates a durable attention record and uses the dashboard's existing notice flow;
a plain request does not answer a prompt or guarantee a push notification. Push
remains opt-in and requires a supported hosted session. Repeating an unresolved
request updates its occurrence count; after an uncertain result, inspect the
existing request before retrying.

If you have a parent, your request goes to your parent first, not the human:
the parent receives one waking escalation mail with the question and the
commands to answer or escalate it, and the human sees it greyed as "with
parent" (and may still answer). The parent answers with
`ftown attention answer <child-id> <event-id> --option <n>` (or
`--text "<reply>"`) only from facts it holds — the plan, the agreed contract,
earlier human answers — and escalates preferences and irreversible choices
with `ftown attention escalate <child-id> <event-id> --note "<context>"`.
Only the parent raises a parent-routed question to the human. Use
`ftown sessions attention ... --to human` for things only the human can
provide, such as credentials or approvals.

### Questions with answers

Add `--option <label>` (repeatable) to ask a question the human answers in the
dashboard inbox. `--multi` allows several choices; `--no-text` disallows a
free-text reply. Without options the question is free text. Add `--wait` to
wait until the question is answered or dismissed. Set `--timeout <seconds>` for a bounded
wait. After a timeout the question stays open. Check it later with
`ftown sessions attention-status <event-id> --wait`. The command prints the
event ID.

On a notice without a question, **Send reply** queues the text as a session message. The dashboard and an updated bridge use a reply ID to confirm a retry. “Queued” means the owner saved the message in the session inbox.

Delivery: a waiting command (`--wait`) in the session that asked prints the
answer; otherwise it arrives as ftown mail
from "You" starting with `[ftown attention answer id=...]`. If a waiting command
is stopped before it prints the answer, the answer arrives as mail. If the mail
was faster, the command prints the answer with a line that says it is the same one. When the parent
answers, the same delivery applies but the mail sender is the parent session.

Claude Code `AskUserQuestion` calls inside an FTown session are answered from
the same inbox. When the hook has already stopped waiting, your dashboard answer goes to
the session as a direct message. See `references/sessions.md` for exit codes and waiting details.

Attach one GitHub pull request with `ftown sessions pr <URL>`; another URL
replaces it and `--clear` removes it. This records a link without creating a PR.
While the bridge runs, linked agent sessions receive durable inbox mail when GitHub's observed current-head rollup
checks fail, pass or stay cancelled, or the PR merges. Only the newest run of each check counts, so a cancelled
run that a newer one replaced does not. Link association enables this automatically;
clearing the link stops future observations. The bridge uses local `gh` authentication
and polling (typically once a minute for an open PR),
so rate limits, authentication, offline periods and changes between polls can delay or
miss transitions. Durable enqueue does not guarantee an agent reads or processes mail.
Mail for already-stopped agents stays queued without starting them;
an already-admitted delivery can finish as a session stops. These facts do not
authorize a merge or other action. Both commands target trimmed
`$FTOWN_SESSION_ID` unless you supply `--session-id <id>`; they never guess identity from the working directory.
Older bridges report `bridge_upgrade_required` before mutation.

## Harness accounts

Register separate Claude or Codex configuration directories with
`ftown accounts add <id> --harness claude|codex --config-dir <absolute-path>`.
Adding an account sets up its harness hooks and skill link. Use `--no-setup` to
defer setup. If setup fails, the account remains saved; run `ftown setup` to retry.
Account IDs are lowercase slugs; `default` is reserved and means the harness's
normal configuration directory. Paths must be absolute and are used as-is for
the harness environment variable (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`). FTown
does not copy, link, or read credentials between account directories.

Choose an account when starting a session with `ftown sessions create
--shell claude --account personal ...` (or `--shell codex`). A child started
on its root’s bridge inherits the root’s account unless `--account` is supplied. A child on another harness does not: it uses that harness's default account, and is refused when `--allowed-accounts` leaves out `default`. A session started by that child inherits nothing from further up either, so name its account with `--account`. A handoff to another harness follows the same limits, before it stops the old session. For a remote root, choose an account registered on the child’s bridge or use its default.
To constrain future children, set `--allowed-accounts personal,work`; the
bridge enforces this policy for CLI and API requests, intersecting a child's
requested list with inherited restrictions so descendants can only narrow it.
When a parent resolves through an alias, both policies apply. Attempts to select an account outside the parent's
list fail with `account_not_allowed`. An omitted policy leaves children
unrestricted. Setup installs FTown hooks, skill links, and supported plugins
for the default configuration and each registered account configuration. When
`CLAUDE_CONFIG_DIR` or `CODEX_HOME` names a registered account, the default is
`~/.claude` or `~/.codex`; setup uses it only if it exists, and says so. For
Codex accounts, setup links the skill into `CODEX_HOME/skills`, a Codex
compatibility skill root.

To ask with options or free text, use `ftown sessions attention --option ...` or
`--questions-json`, then check the returned event ID with `ftown sessions
attention-status <event-id>` until it is resolved. `event.answer` holds the
answer; a resolution without an answer means it was dismissed. The inbox,
acknowledge and resolve operations never answer the agent's question.

For tasks performed in an FTown session, associate the task's GitHub PR when
created or updated, before the completion notice: use `ftown sessions pr <URL>`.
Omit this step for tasks without a PR; never invent a PR or guess a session
identity.

Once the task is complete, a top-level session requests user attention **once
per completed task**, before the final handoff, using
`ftown sessions attention --title 'Work complete'
--message "<truthful outcome, checks and PR summary>"`.
Do not send a completion notice every turn; retain the uncertain-result guidance
above. If you have a parent, do not raise "Work complete": set your card to
`done` and report your result to the parent as assigned; the parent raises one
completion notice for the whole job. See the completion example in
`references/sessions.md`.

## Cleanup

Session cleanup is an explicit user or orchestrator action. Reporting a result
does not remove a child automatically. Keep sessions available for follow-up
until cleanup is requested or the coordinating task calls for it.

```bash
ftown sessions remove <finished-session-id>
ftown sessions archive
ftown sessions revive <archived-session-id>
```

Removal archives the session; revival creates a new session id and resumes its
agent conversation when supported. Preserve useful results before cleanup.

For children that write code, create them with their own worktree:
`ftown sessions create --parent --worktree [--branch <b>] [--base <ref>]`.
`ftown sessions remove <id>` retires a bridge-created worktree when it is
clean and merged or pushed; otherwise it keeps the worktree and says why.
It also keeps one with files that git ignores, such as `.env` or notes, unless
they can plainly be built again (`node_modules`, `dist`). `--keep-worktree`
always keeps it, `--force-worktree` removes it with everything in it.
Inspect or clean up archived worktrees with `ftown worktrees list` and
`ftown worktrees prune`. `ftown worktrees remove <path>` says what one still
holds; add `--force` only when none of that is needed any more.

## Connection and compatibility

The commands read `~/.ftown/bridge.json`. Anyone who can read that file can
control the bridge's sessions. ftown does not install a ticket system or provide a workflow
runner. Independently installed coordination tools remain yours to manage.
