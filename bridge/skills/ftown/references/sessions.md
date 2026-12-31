# ftown cross-session CLI

Use `ftown sessions`, installed by explicit `ftown setup` before the bridge starts. It reads `~/.ftown/bridge.json` automatically.

```bash
ftown sessions --help
```

Unified skill wrapper: `scripts/ftown` in this skill directory delegates to the
top-level `~/.ftown/ftown` dispatcher.

**Trust model:** anyone who can read `bridge.json` can control **every** ftown session on that bridge.

## Commands

```bash
# List sessions (JSON)
ftown sessions list

# Spawn a child agent (uses FTOWN_SESSION_ID for --parent; --require-green-pr blocks done until PR CI is green)
ftown sessions create \
  --prompt "Review the auth module and summarize" \
  --workdir /path/to/repo \
  --name auth-review \
  --require-green-pr \
  --parent

# Metadata
ftown sessions get <session-id>

# Terminal output (JSON by default; add --plain for raw lines)
ftown sessions screen <session-id> --limit 200

# Search output (--offset/--limit paginate screen and grep)
ftown sessions grep <session-id> --pattern 'error|failed' --offset 0 --limit 100

# Type into another running session
ftown sessions keys <session-id> 'y'

# Liveness
ftown sessions running <session-id>

# Stop and remove a session (kept as a tombstone in the archive)
ftown sessions remove <session-id>

# List archived (removed) sessions: id, name, removedAt, shellType
ftown sessions archive

# Recreate a removed session from its tombstone (resumes the agent
# conversation when a claude/cursor/codex/Pi/OMP/grok/antigravity session id was recorded; Kimi Code
# continues by working directory; the revived session gets a NEW id)
ftown sessions revive <session-id>

# Continue a blocked session in a new session on the same worktree
ftown sessions handoff <session-id> [--shell <harness>] [--model <model>] [--name <name>]
```

## Status, board and events

Each session has a card: state (`working`, `blocked`, `waiting_review`,
`done`, `failed`), headline, optional progress, blocker and next step. Keep
your own card current at meaningful transitions, not every turn. Writing a
card wakes nobody. The target defaults to `FTOWN_SESSION_ID`; `--session-id
<id>` selects another session.

```bash
# Print my card
ftown status [--json] [--session-id <id>]

# Update my card (omitted fields unchanged; first write needs --state and --headline)
# Green means two looks a minute apart, so done can be refused for a minute after the last check.
# --force bypasses --require-green-pr only when called by the session's parent (exits 5 on 409).
# The gate is advisory: any local process can present the parent's id (local CLI trust model);
# it stops honest mistakes, not malicious agents. PR status is fetched fresh (<=15s) at the gate.
ftown status set [--state <s>] [--headline <t>] [--progress <d>/<t>|--no-progress] \
  [--on human|parent|external|session:<id>] [--text <t>] [--next <t>|--no-next] [--force] [--session-id <id>]

# Remove my card
ftown status clear [--session-id <id>]

# One line per child of my tree
ftown board [--json] [--since <n>] [--ready] [--all] [--session-id <id>]

# Wait until a board condition holds
ftown board [--wait --until any-change|any-done|any-blocked|all-done|any-ready [--timeout <s≤300>]] [--session-id <id>]

# Tree events for my tree (status, attention, pr, preview, exit, idle, result, mail, plan, removed)
ftown events [--json] [--since <n>] [--limit <n>] [--wait [--timeout <s≤300>]] [--session-id <id>]
```

Both keep waiting for events while the bridge restarts, for example for its
update, and end with an error when it does not answer for about a minute.
A restart at the very end of the wait can add up to that minute to `--timeout`.

`--ready` lists only children whose PR checks passed and who are not done;
`--all` includes retired (archived) children after the live ones, newest
first, capped at 50 and suffixed `(retired)` in plain output; `--since <n>`
limits the board to children with events after that cursor (the board
prints its cursor). Pass the cursor back as `--since` to see only what
changed. Plain board output appends a `planned` section after the child
rows: up to 5 ready plan items as `→ <id> <title>`, then `+N more` when
more are ready.

Tree events also include `plan` (one per plan change, summary
`<id> <state>: <title>`, plus ` → ready: <id>, …` when items become ready)
and `removed` (summary `removed`, when a child is removed or archived
while not already exited).

Exit codes for `status`, `board` and `events`: 0 ok, 1 error, 2 usage,
3 wait timed out with the condition unmet.

A card state of `blocked` is something the agent sets. Separately, the
bridge marks a session blocked when its screen shows a usage limit, a rate
limit, or an expired login, when Claude reports that a turn ended on one, or
when an agent reaches `error` or exits without a
result report. An interactive shell that reaches `completed` is not a failure.
A usage or rate limit stays marked until the agent works again, a login block
until the model answers. Claude reports such a turn through a hook that versions
before 2.1.78 do not accept, so setup writes it only when every Claude it finds is
newer. Run `ftown setup --repair` after installing an older Claude.
Reasons are `usage_limit`, `rate_limit`, `auth`, `crashed`,
and `exited`. A program that could not be started at all is `crashed` too, with
`start: could not start` in the mail and the cause when ftown knows it. `resetAt` is set when the screen names a reset time. The
parent receives one waking escalation per transition (reason, reset time,
last screen lines, worktree, linked PR, plan item). Repeating the same
transition does not send another mail. Plain `ftown board` appends
`blocked <reason>` and, when known, `resets HH:MM`. The dashboard session
row and Overview show the same badge. A session with no parent raises a
human attention item titled `Session blocked`, or `Could not start`, instead.

## Hand off a blocked session

```bash
ftown sessions handoff <session-id> [--shell <harness>] [--model <model>] [--name <name>]
```

Handoff commits uncommitted changes as `wip: handoff from <id>` only in a
bridge-created worktree, a linked git worktree, or a working directory that
is itself the git toplevel and is not this checkout. Otherwise it records
why it skipped the commit and still continues. It then creates a new
session in that same directory. If the directory is gone, handoff is refused
and the old session goes on. The brief carries the original prompt, the
block reason, about the last 300 screen lines, `git log` and `git diff
--stat` against the worktree base, the linked PR, and the plan item. The
plan item and PR link move to the new session. The old session is archived.
Finish and archive or move a manager’s children before replacing it. A worker with an active binding on a remote manager must finish or release that plan item before handoff.
The command prints the new session as JSON, or only the id with `--plain`.
The default name is `<old name> handoff`. Omit `--shell` and `--model` and
the bridge picks the next routing model that still has quota; if routing
has none, it keeps the old harness and model. Exit codes: 0 ok, 1 error,
2 usage.

## Plan list

The plan is the manager's plan, not a ticket system: a todo list with
precedence stored on the manager (parent) session. It defaults to
`FTOWN_SESSION_ID`; `--session-id <id>` targets another session's plan.

```bash
# List in plan order (--json passes the PlanView through)
ftown plan [--json] [--session-id <id>]

# Add (title is the remaining words; precedence via --after/--priority)
ftown plan add <title...> [--note <t>] [--after <id,id>] [--priority 1|2|3] [--session-id <id>]

# Link an existing child, or set state directly
ftown plan start <id> --session <child-id> [--session-id <id>]
ftown plan done <id> [--session-id <id>]
ftown plan drop <id> [--session-id <id>]
ftown plan todo <id> [--session-id <id>]

# Edit or remove (removing strips the id from other items' after lists)
ftown plan edit <id> [--title <t>] [--note <t>|--no-note] [--after <ids>|--no-after] [--priority n] [--session-id <id>]
ftown plan rm <id> [--session-id <id>]

# Create a child for a plan item (marks it started, linked to the child)
ftown sessions create --parent --plan-item <id> --prompt "<task>"
```

List marks: `→` ready, `·` waiting, `▸` started, `✓` done, `✗` dropped,
printed as `<mark> <id> [P<priority>] <title>` plus `(after p1,p2)` or
`→ <child name>` when linked. Ordering is ready first, then waiting (both
by priority ascending, then creation time), then started, done and
dropped. An item is ready when it is `todo` and every item in its `after`
list is `done` or `dropped`; precedence is set only with `--after` and
`--priority` (1 is highest). Item ids are `p<n>` and are never reused.
Limits: 200 items, title 140 characters, note 500, at most 20 `after`
ids; `after` ids must exist, with no self-reference or cycles.

`--plan-item <id>` (on `ftown sessions create`, requires `--parent` or
`--parent-id`) fails with an error before any session is created when the
item is unknown or not `todo`; after creation the item becomes `started`
with the child linked. For a remote manager, the destination confirms the binding before launching the worker. A local linking failure warns and leaves the launched session running. When a linked child's card becomes `done`, the item becomes
`done`; a `failed` card leaves it `started` for the manager to decide.
Setting an item back to `todo` clears its linked session. Exit codes for
`ftown plan`: 0 ok, 1 error, 2 usage.

## Manager brief

A coordinating session keeps a markdown brief plus timestamped notes; the
dashboard overview renders the brief, the last 10 notes and the session's
children automatically. The target defaults to `FTOWN_SESSION_ID`.

```bash
ftown brief show [--json] [--session-id <id>]
ftown brief set (--file <path.md> | --text <t> | --clear) [--session-id <id>]
ftown brief note <text...> [--session-id <id>]
```

Text is markdown, at most 16384 characters; a note is a single line of
1–280 characters; at most 50 notes are kept (oldest dropped). Control
characters except newline and tab are stripped; text over the limit is an
error (exit 1), never truncated.

## Worktrees

Children that write code can get a bridge-created git worktree. The default
branch is `ftown/<slug(name)>` at `<repoRoot>/.claude/worktrees/<slug(name)>`;
the base defaults to the current branch of the working directory (a detached
HEAD needs `--base`). `--base HEAD` means the branch checked out there, or the
commit on a detached HEAD. Only bridge-created worktrees are ever removed.

```bash
ftown sessions create --parent --worktree [--branch <b>] [--base <ref>] [--workdir <dir>]
ftown sessions remove <id> [--keep-worktree | --force-worktree]
ftown worktrees list [--json]
ftown worktrees prune [--json]
ftown worktrees remove <path> [--force] [--json]
```

On remove, a clean worktree whose branch is merged or fully pushed is
retired (worktree removed; the branch is deleted only when merged);
otherwise it is retained and the command prints why (for example
`worktree retained: 2 unpushed commits`). `--keep-worktree` always retains,
`--force-worktree` forces removal. A worktree with commits that are in no
branch (made on a detached HEAD) is always retained without it. If the base branch is gone, the branch is
compared with the default branch of `origin` as last fetched. If that is not
known either, the worktree is retained. `prune` applies the same rule to archived
sessions only.

Files that git ignores would go with the folder without a word, so a worktree
that has some is retained and up to three are named (`3 files or folders that
git ignores: .env, notes/ and 1 more`). The same holds for files marked
assume-unchanged or skip-worktree, whose changes git does not report. Links do
not count, nor does what a tool plainly builds again: `node_modules`, `.next`,
`.nuxt`, `.svelte-kit`, `.turbo`, `.parcel-cache`, `dist`, `build`, `target`,
`coverage`, `__pycache__`, `.venv`, `venv`, `.pytest_cache`, `.mypy_cache`,
`.ruff_cache`, `.gradle`, `test-results`, `playwright-report` (whole ignored
folders without a git repository of their own), `*.tsbuildinfo`, `*.pyc`,
`.DS_Store` and `Thumbs.db`. If ftown cannot look, the worktree is retained.

A project can name more of its own; ask its owner first:

```bash
git config --add ftown.rebuildable "ui/public/generated.wasm"
```

A plain name counts in every folder, a path from the top of the worktree. `*`
stands for part of one name, `**` for any folders. A pattern that would hit
everything or leaves the project is not used, and `.env*` and `.security-notes`
have to be named exactly.

`ftown worktrees remove <path>` says what would be lost with one worktree of a
removed session and changes nothing; with `--force` it removes it with
everything in it. It refuses, also with `--force`, while an agent or a program
works in the folder, or when that cannot be told (always on Windows).

## Preview session files

```bash
ftown sessions preview ./dist
ftown sessions preview ./index.html ./app.js ./site.css ./logo.png
ftown sessions preview ./preview.html ./notes.md
ftown sessions preview --add ./extra.html
ftown sessions preview --remove notes.md
ftown sessions preview --clear
ftown sessions preview --session-id <id> ./preview.html ./notes.md
```

The target defaults to `FTOWN_SESSION_ID`. Relative arguments resolve from the CLI's current directory and must lie within the session working directory.

Pass a dedicated output directory to publish a static site. FTown registers its HTML and Markdown pages, opens a root `index.html` or `index.htm` first, and uses site-relative names such as `guide/index.html` in the selector. HTML pages can load local classic scripts, JS modules with relative imports, stylesheets, CSS imports, fonts, and images. Relative links switch the selected page. Ordinary network requests are blocked in the preview iframe. Markdown supports GFM and embedded data images.

A directory can contain up to 64 supported assets totaling 8 MiB. The session allows up to 12 pages. When registering, one picture, animation or font may have 1 MB (a file, or embedded as a `data:` address and counted decoded) and one page 3 MB with everything it loads, before compression. Scripts and stylesheets count only for the page. Otherwise nothing is registered, the previous preview stays, and the message names the file, its size and the limit. A page that grows after registering is shown up to 8 MB. The dashboard loads a page above 1 MB of transfer only when the person presses Load, and asks again for each new version. Video and sound do not play in a preview. Use built browser assets and omit source dependencies. Registered page and asset edits are live. Re-run registration when adding or renaming files. For an explicit subset, pass the HTML pages and their assets together.

`preview <path...>` replaces the registration. `--add <path...>` adds or replaces entries with matching names. `--remove <name...>` removes the exact selector names, and `--clear` clears the registration. Closing the dashboard pane keeps the files registered. Use `--session-id <id>` to select the target session.

Preview conversation input arrives through the session's existing ftown mail.
Post a tool-authored reply with:

```bash
ftown sessions preview-reply --message "The preview is ready."
ftown sessions preview-reply --message-file ./reply.txt
printf 'First line\nSecond line\n' | ftown sessions preview-reply --message-file -
```

The target defaults to `FTOWN_SESSION_ID`; `--session-id` selects an explicit
session. Replies are limited to 4096 UTF-8 bytes. Preserve the returned ID and
pass it with `--id <uuid>` alongside the same text when retrying an uncertain
result. A queued message does not mean an agent has read it.

## Ask the human or associate a pull request

```bash
# Request human input for this session (JSON {event} by default)
ftown sessions attention --message "Please review the migration plan" --title "Review requested"

# Ask a single-select question and block until the human answers (default timeout 600 s)
ftown sessions attention --title "Pick a database" --message "Which database should I use?" \
  --option Postgres --option SQLite --wait

# Multi-select without free text
ftown sessions attention --message "Which checks should run?" --option Lint --option Test --option Typecheck --multi --no-text

# Several questions (array or {"questions": [...]})
ftown sessions attention --message "Setup" --questions-json '[{"question":"Runtime?","options":["Node","Bun"]},{"question":"Notes?"}]'

# Check a question later (one GET; --wait long-polls)
ftown sessions attention-status <event-id>
ftown sessions attention-status <event-id> --wait --timeout 300

# Set or replace this session's single GitHub PR link (JSON {session})
ftown sessions pr https://github.com/owner/repo/pull/123

# Clear the association
ftown sessions pr --clear

# Explicit target overrides FTOWN_SESSION_ID for either command
ftown sessions attention --session-id <id> --message "Which approach should I take?"
ftown sessions pr --session-id <id> https://github.com/owner/repo/pull/123
```

Both commands use trimmed `FTOWN_SESSION_ID` when `--session-id` is omitted;
missing/invalid identity, empty/oversized text, malformed URLs and contradictory
arguments fail before transport. There is no working-directory or latest-session
fallback. Title is optional (default `Session needs your input`, max 200 characters);
message is required (max 2000). Controls and common credentials are sanitized.
`--plain` prints a concise success summary. `--help` is read-only.

Attention persists an `agent_needs_input` event, returns its exact ID and updates
the existing dashboard attention flow. Logical duplicate unresolved requests
coalesce while recording occurrences; resolving it permits a new incident.
Only creation triggers notification, and hosted push remains opt-in with existing
session/harness eligibility. For a parent-routed item, creation notifies only
the parent; the dashboard notice and push fire if it is escalated to the human.
Do not automatically retry an uncertain mutation.
Acknowledging/resolving an event never answers or approves a CLI prompt.

### Questions and answers

`--option <label>` is repeatable and builds one question whose message is the
`--message` text, with those labels as choices. `--multi` allows several choices
and `--no-text` disallows free text; without options the question is free text.
`--questions-json` takes an array of questions or `{ "questions": [...] }`, where
each question has `question`, optional `header`, `options` (strings or
`{label, description?}`, at most 8), `multiSelect` and `allowText`. It cannot be
combined with `--option`, `--multi` or `--no-text`. `--multi` and `--no-text`
need `--option`; `--timeout` needs `--wait`; `--wait` needs questions. Questions
require a bridge reporting `capabilities.attention.prompt === true`; otherwise
the command fails before writing and asks you to update the bridge.

`--wait` and `attention-status --wait` print `Waiting for an answer (attention <id>)...`
to stderr and wait until the question is answered or dismissed. To return earlier,
set `--timeout <seconds>` (1–86400). The question stays open when this wait ends.

| Exit | Meaning |
|------|---------|
| 0 | Answered; the formatted answer is printed to stdout |
| 2 | Resolved without an answer (dismissed or otherwise closed) |
| 3 | Still pending (`attention-status` without `--wait`) |
| 124 | Timed out; check later with `attention-status <id> --wait` |
| 1 | Error, including invalid flags or JSON and transient failures after retries |

Without `--wait`, `attention` prints the event ID when questions are present, so
the agent can check later with `attention-status`.

Delivery: the human answers in the dashboard inbox. A live waiter (`--wait`,
or `attention-status --wait`) receives the answer
directly. If nobody is waiting, the answer is sent as ftown mail from "You"
(`fromName` "You", thread `attention:<id>`) whose body starts with
`[ftown attention answer id=<id>]`. Claude Code `AskUserQuestion` calls inside an
FTown session follow the same path and are answered from the dashboard inbox.
Choosing “Answer in terminal” hands control back to Claude. FTown also returns control to Claude
after about an hour. If the question is still open, a later dashboard answer goes to the session inbox.

### Parent-first routing

When the asking session has a running parent, the request goes to the parent
first: the parent receives one waking escalation mail (`[ftown question ...]`)
naming the commands below, and the human's inbox shows the item greyed as
"with parent" (the human may still answer it). There is no timer; only the
parent, or the parent stopping while the item is open, moves it to the human.

```bash
# Open parent-routed questions from my children (plain: `<child> <eventId> <title>` plus options)
ftown attention list [--json]

# Answer a child's question (as the parent)
ftown attention answer <child-id> <event-id> (--option <n|label>... | --text <t> | --answers-json <json>) [--json]

# Raise it to the human instead (note at most 500 characters)
ftown attention escalate <child-id> <event-id> [--note <t>] [--json]

# Bypass the parent: only the human can provide this
ftown sessions attention --to human --message "Please paste the API token" --title "Credential needed"
```

Answer only from facts you hold — the plan, the agreed contract, earlier
human answers. Preferences and irreversible choices are escalated, not
answered. A parent answer is delivered exactly like a human answer (live
waiter, or mail whose sender is the parent session).

Exit codes for `ftown attention`: 0 ok, 1 error, 2 usage, 4 forbidden (the
caller is not the child's parent), 5 conflict (already resolved or already
escalated to the human).

PR links accept only HTTPS GitHub `/owner/repo/pull/<positive-number>` URLs.
Outer whitespace, query/fragment and a trailing slash are normalized; credentials,
nondefault ports and other paths/hosts are rejected. No GitHub request is made.
Attaching/replacing/clearing is metadata-only; omitting it on an update preserves
its value. New sessions/children do not implicitly inherit a parent's PR.

New commands probe the exact bridge capability before writing; update old bridges
with the exact version setup command in their readiness hint.

## Direct session mail

For a project conversation, use `ftown discuss post` to start a thread. When
a discussion notification arrives in your inbox, run its `ftown discuss reply`
command with your reply text.

`tell` posts to the target session's **inbox**. Mail is delivered into the
recipient's context automatically (as `[ftown mail]` context), so there is no
keystroke injection by default. Claude and codex use turn-boundary hooks. The bundled extension for Pi and OMP keeps a cancellable long-poll open and starts a native
follow-up turn when mail arrives, even when the session is idle. opencode's
installed plugin delivers pending mail as a new prompt when a turn goes idle.
Muse's installed `ftown` plugin reports the native session id on SessionStart
and pumps pending mail as context on Stop.
Grok's ftown hooks (`~/.grok/hooks/ftown.json`) report the native session id
and deliver mail that arrives mid-turn when the turn ends; the typed nudge
remains the fallback for an idle Grok agent.
Antigravity's ftown Stop hook (`~/.gemini/config/hooks.json`, entry `ftown`)
reports the conversation id and delivers mail at turn end.
Grok and Antigravity hooks do not run in the interactive TUI until the folder
has been trusted in that CLI's own trust prompt; the owner answers it once per
folder, and ftown does not bypass it.
Cursor and shell sessions rely on a one-line nudge to run `ftown harness
mail read` instead. Each new batch of mail nudges the recipient at most once;
un-read mail stays in the inbox. Mail types are `message`, `task`, `result`,
`escalation` and `fyi`; `fyi` is for non-urgent notes and never wakes the
recipient. Progress and status go on the session card (see above), never as
mail.

```bash
# Tell a specific session
ftown sessions tell <session-id> "tests are green, ship it"

# Group related direct messages in the recipient's inbox
ftown sessions tell <session-id> --type task "implement the API client"
ftown sessions tell <session-id> --type result --thread <id> "done, 0 failures"

# Tell my parent / children / siblings (resolved via FTOWN_SESSION_ID)
ftown sessions tell --parent "child finished phase 1"
ftown sessions tell --children "pause and report status"
ftown sessions tell --siblings "I grabbed the lock, stand by"

# Last resort: inject as terminal keystrokes instead of mail
ftown sessions tell <session-id> --keys "wake up"

# Read my own inbox (requires FTOWN_SESSION_ID; alias: mail)
ftown sessions inbox            # --peek / --limit N / --all / --json
```

### Mail to a session on another bridge

`ftown harness mail send --parent`, `ftown sessions tell` and mail the bridge sends
for you (parent questions, blocked-session escalations) use one durable queue on
the sending bridge. The message is stored there before the first attempt.

| Result | Text (`harness mail send`) | JSON | Exit |
|--------|------|------|------|
| Stored in the recipient's inbox | `mail <id> delivered to <session>'s inbox` | `"delivery":"delivered"` | 0 |
| Kept for later | `mail <id> queued; <bridge> is offline. ...` | `"delivery":"queued"`, `"reason"` | 0 |
| Refused (no such session, invalid mail, queue full) | the error | `error` | 1 (`tell` prints the error per target and exits 0) |

`reason` is `offline`, `unconfirmed` (sent, but the link dropped before the answer) or
`waiting` (earlier mail to the same session is still queued, or the bridge cannot
take it yet). JSON for another bridge also has `bridge` with its `id` and `label`.
`id` is the ID the message has in the recipient's inbox.

- Do not resend queued mail. The bridge retries when a link to the other bridge
  opens, periodically with backoff over an open link or the LAN, and after a
  restart. The recipient gets each message once, in order per session.
- Queued mail expires after 7 days. If it expires, the session is gone, or the
  bridge was removed from the workspace, the sending session gets one mail from
  `mail delivery` with the reason and the undelivered text.
- At most 500 messages wait for one bridge; more fail with `Mail queue for <bridge> is full`.
- A question for a parent whose bridge is unreachable also goes to the human at once.

Sender is resolved from `FTOWN_SESSION_ID` (omitted when unset).
Fan-out targets are messaged sequentially, one JSON result line per target.

### Create options

| Flag | Description |
|------|-------------|
| `--shell` | Explicit harness override: `claude`, `cursor`, `codex`, `grok`, `muse`, `antigravity`, `pi`, `omp`, `kimi-code`, `opencode`, `shell`, or Claude Code provider flavors `zai`, `kimi`, `deepseek`, `fireworks`. When omitted inside a session, inherits that session's harness; outside a session, defaults to `claude`. |
| `--prompt` | Initial task — passed as a CLI launch argument to `claude`/Claude provider flavors/`cursor`/`codex`/`grok`/`muse`/`antigravity`/`pi`/`omp` (typed after boot for other shells) |
| `--workdir` | Working directory |
| `--project <name\|id>` | Existing project, by project ID or case-insensitive exact name; resolved to its canonical name and ID. An unknown name fails with suggestions and the list of existing projects. Children inherit their manager’s project (ignores `--project`). Inside a session, a new root without `--project` joins the caller’s project, including on another bridge. Outside a session it is required for a new root. |
| `--new-project` | Allow `--project` to name a project that does not exist yet. |
| `--name` | Dashboard label |
| `--effort <level>` | Reasoning effort for claude, codex, grok, muse, antigravity and omp (opencode: `--model provider/model#<level>`) |
| `--command` | Full command override, run exactly as written: skips the `--shell` builder and the flags it adds for unattended runs (a codex launched this way asks for approvals). Not for setting a model or effort. |
| `--parent` | Make the calling session (`$FTOWN_SESSION_ID`) the immediate parent, including when creating on another bridge. |
| `--parent-id` | Explicit parent session UUID |
| `--plan-item <id>` | Do plan item `p<n>` of the parent (requires `--parent` or `--parent-id`; see Plan list) |
| `--worktree` | Create a bridge-owned git worktree for the session (see Worktrees) |
| `--branch <b>` | Worktree branch (requires `--worktree`; default `ftown/<slug(name)>`) |
| `--base <ref>` | Ref the worktree branch starts from (requires `--worktree`) |
| `--model` | Harness model name or provider/model pattern (when supported) |

Provider-flavored shells (`zai`, `kimi`, `deepseek`, `fireworks`) run Claude
Code with provider-specific default endpoint/model environment. They require a
machine token on the bridge host, e.g. `ftown env set zai <token>`.

Returns JSON with the new `session.id` — use that id for `screen` / `grep` / `keys`.
`ftown sessions create` waits a few seconds for the child to stay running. If the
child errors, exits, or becomes blocked during that wait, the command exits
non-zero and prints the reason instead of a created line. A failure after the
command returns still mails the launching session, with a non-empty reason.

## Typical workflow

```bash
ftown sessions list
ftown sessions create --prompt "Run tests and report" --workdir "$PWD" --parent
# -> note session.id from JSON

ftown board --wait --until any-done --timeout 300
ftown board
ftown sessions grep <child-id> --pattern 'FAIL|Error'
```

### Completion handoff

A top-level session (no parent): when the task creates or updates a GitHub PR,
associate its actual URL with the FTown session before the completion notice.
Then request user attention once the task is complete, before the final handoff. Replace the sample URL and summary
below with truthful outcomes and checks (including checks not run):

```bash
ftown sessions pr https://github.com/owner/repo/pull/123
ftown sessions attention --title 'Work complete' \
  --message 'Outcome: <actual result>. Checks: <actual results or not run>. PR: https://github.com/owner/repo/pull/123'
```

For tasks without a PR, omit the PR command and PR summary. Use the verified
`FTOWN_SESSION_ID` or explicit `--session-id`; never guess a target.

Send one completion request per completed task, not repeated per-turn notices.
Logical duplicate coalescing does not justify retries after an uncertain outcome;
inspect the existing request first, as described above. Child agents do not
raise "Work complete": they set their card to `done` and send their assigned
result to the parent, and the parent raises one completion notice for the
whole job.

## Environment

Spawned ftown sessions receive:

- `FTOWN_SESSION_ID` — this session (use with `--parent`)
- `FTOWN_PARENT_SESSION_ID` — the parent session id, set on children spawned with `--parent` / `--parent-id`
- `FTOWN_HOOK_PORT` / `FTOWN_HOOK_TOKEN` — hook forwarding (not for cross-session control)

Agent children (any `--shell` except `shell`) spawned with a parent also get an
automatic one-paragraph briefing prepended to their first input: it states their
name/id and parent name/id. It explains how to report via
`ftown harness mail send --parent --type result` (or `--type escalation` when blocked).
The creator's `--prompt` follows after a `Task:` line. Session cleanup is an
explicit user or orchestrator action; see the ftown skill.

A task and optional parent link are sufficient for coordination. Legacy
`--orchestrator` and request booleans are accepted as ignored compatibility inputs;
there is no role briefing or injected role environment. Explicit user-supplied
environment variables remain untouched.

## HTTP API (optional)

The CLI wraps the loopback API. Raw access if needed:

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/sessions` | List |
| POST | `/api/sessions` | Create |
| POST | `/api/sessions/:id/handoff` | Hand off (`{ shellType?, model?, name? }` → `{ session }`). Blank harness and model use the next routing pick with quota. A partial failure is HTTP 500 and the error text includes the new session id. |
| PATCH | `/api/sessions/:id` | Rename, move or associate a PR (`{ name?, parentSessionId?, pullRequestUrl? }`; `null` detaches/clears) |
| POST | `/api/sessions/:id/attention` | Request input (`{ message, title?, questions?, to?: 'human' }`) → `{ event }`; invalid `questions` → 400 `invalid_prompt` |
| POST | `/api/sessions/:id/attention/:eventId/answer` | Parent answers a child (`{ answers }`); 403 not the parent, 409 resolved |
| POST | `/api/sessions/:id/attention/:eventId/escalate` | Parent raises it to the human (`{ note? }`); 403 not the parent, 409 already human/resolved |
| GET | `/api/sessions/:id/attention/routed` | Open parent-routed items of my children → `{ items }` |
| GET/PUT/DELETE | `/api/sessions/:id/brief` | Read, set/clear (`{ text: string \| null }`) or delete the manager brief |
| POST | `/api/sessions/:id/brief/notes` | Append a brief note (`{ text }`) |
| GET | `/api/sessions/:id/plan` | Read the plan (`PlanView`: ordered items plus ready ids) |
| POST | `/api/sessions/:id/plan` | Add a plan item (`{ title, note?, after?, priority? }`) → `{ item }` |
| PATCH | `/api/sessions/:id/plan/:itemId` | Edit a plan item (`{ title?, note?: string\|null, after?, priority?, state?, sessionId?: string\|null }`) → `{ item }`; item id is `p<n>` |
| DELETE | `/api/sessions/:id/plan/:itemId` | Remove a plan item (strips it from other items' `after`) → `{ ok: true }` |
| GET | `/api/worktrees` | List bridge-owned worktrees with git status |
| POST | `/api/worktrees/prune` | Retire eligible archived worktrees → `{ removed, retained }` |
| GET | `/api/sessions/:id/attention/:eventId` | Read one item (`?waitSeconds=0..25` long-polls until resolved) → `{ event }`; 404 `attention_not_found` |
| POST | `/api/sessions/:id/attention/ask` | Harness hook: record an AskUserQuestion (`{ toolName, toolUseId, toolInput }`) → `{ event }` or `null` if not promptable |
| GET | `/api/sessions/:id/screen` | Terminal lines |
| POST | `/api/sessions/:id/grep` | Search |
| POST | `/api/sessions/:id/keys` | Send keys |
| GET | `/api/sessions/:id/running` | PTY liveness |
| POST | `/api/sessions/:id/inbox` | Send mail (`{ body, from?, fromName?, type?, threadId?, idempotencyKey? }`); a repeated `idempotencyKey` is stored once |
| GET | `/api/sessions/:id/inbox` | Read mail (`?wait=&peek=&limit=&all=`). Without `peek=1` it marks as read what one answer of 200,000 bytes holds; the rest stays unread for the next call |
| POST | `/api/sessions/:id/message` | Inject a message line as keystrokes (`{ text, from? }`) |
| PUT | `/api/sessions/:id/preview` | Replace or add preview files, local CLI only (`{ paths: string[], mode: 'replace' \| 'add' }`) |
| DELETE | `/api/sessions/:id/preview` | Remove preview files by name or clear the preview, local CLI only (`{ names?: string[] }`; absent names clears all) |
| DELETE | `/api/sessions/:id` | Remove (tombstone-archived; `?worktree=keep\|force` overrides worktree retirement) |
| GET | `/api/archive` | List removed-session tombstones |
| POST | `/api/sessions/:id/revive` | Recreate a removed session (new id) |

Any session can create a child, including a worker that already has a parent.
Use `ftown sessions create --parent` from the intended manager. Explicit parent
and bridge IDs identify the immediate parent across computers. Creation verifies
up to 32 parent links, starting with the immediate manager. The bridges that own
those ancestors must be reachable when creating a child. Existing workers keep
their recorded parents.

Removing a manager archives only that session. Its children keep running with
the old parent ID; reviving the manager creates a new ID. To restore delegation
for an orphaned leaf, detach it or move it to a live root manager as described
below. If the orphan still has children, finish and archive those children or
move its leaves first.

Reparenting existing sessions supports moving a leaf to a root manager. To move a session under a different parent, PATCH it with the new parent's id:

```json
{ "parentSessionId": "new-parent-session-id" }
```

Set `parentSessionId` to `null` to detach it from its current parent and move it
back to the project root. For a parent on another computer, include its bridge ID in `parentBridgeId`. New root sessions require a project name (`--project` on the CLI or `projectName` in the request body). The request may also carry `projectId` (a project board ID); the bridge adopts the matching project's name and ID, and matches `projectName` case-insensitively against existing projects. Sessions store `projectId` alongside `projectName` and children inherit both; the dashboard groups sessions by `projectId` when present, so renaming a board keeps its sessions together.

Project visibility is saved on each client. Previous bridge and session hiding preferences no longer filter the sidebar. Use **Hide** on the projects you want to hide on that client. Run `ftown sessions list --remembered` to inspect the local bridge’s last peer snapshots. Browsers retain the last state received directly from each approved computer. A new browser needs to see a computer online once before it can show that computer’s sessions offline.

## Copy a folder and launch a worker

Use this workflow when a remote worker needs a one-time copy of local files. Both bridges must belong to the same account and be able to establish a direct link. The recipient needs an unused destination under an existing directory and enough space on that volume for both the snapshot and the extracted files. Keep the source stable during the copy. Transfers support ordinary files and directories and reject symlinks.

1. On the **recipient** (here, `linux`), authorize the sender and reserve the destination. Save the returned receive ID.
   ```bash
   ftown transfer receive /srv/jobs/app-review --bridge mac
   ```
2. On the **sender** (`mac`), send the folder using that ID.
   ```bash
   ftown transfer send ./app --bridge linux --id <receive-id>
   ftown transfer status <receive-id>
   ```
3. Check status on either computer until it reports `state: installed`. From the parent session on the sender, launch the child in the installed folder.
   ```bash
   ftown sessions create --bridge linux --parent --workdir /srv/jobs/app-review --prompt "Run the tests"
   ```

Use `ftown transfer list` to find local transfers or `ftown transfer cancel <receive-id>` to cancel one. If status is `retained`, the recipient has the verified snapshot. Correct the installation problem there and run `ftown transfer retry <receive-id>`, or use `ftown transfer discard <receive-id>` to remove that retained copy.

A copy also finishes on a slow link: at 20 KB/s, 8 MB take about 7 minutes. Keep checking the status instead of starting it again. If it fails because the connection was lost, start over with a new `ftown transfer receive`. A sender older than 0.30.137 can fail on a slow link; update the sending computer.

## Open a port from another bridge

Use this when a server runs on another computer and you need to reach it from here, for example to check a web app a worker started there. The server must listen on that computer's localhost. Run the command on the computer that should reach the port.

```bash
ftown forward 3000 --bridge mac-studio.local
```

Then open `http://localhost:3000` on this computer. Use `--local-port <n>` when the port is in use here. The forward stays after the command ends and after a restart. Check forwards with `ftown forward list --json` and remove one with `ftown forward stop <id>`. Forwards carry TCP only.

## If the CLI is missing

Run `npx ftown@<version> setup`, using the
version in the bridge readiness hint. This works before the installed alias
exists and installs the `ftown` command, compatible
launchers, `~/.ftown/notify.sh`, and updates the unified skill
under `~/.ftown/skills/ftown/` (linked into ~/.agents/skills,
~/.claude/skills, and the OpenCode skills directory:
`$OPENCODE_CONFIG_DIR/skills`, otherwise `$XDG_CONFIG_HOME/opencode/skills`
or `~/.config/opencode/skills`). `ftown setup --repair` restores a missing
OpenCode link. Ordinary starts only check it.

Run `ftown init` on the first bridge and `ftown join` with the writer's invitation on each additional bridge. Start an enrolled bridge with `ftown start`. Open https://ftown.ia.br/ for the browser workspace. To inspect an old bridge before migration, run `ftown workspace cutover inspect`.

### Automatic PR result mail

A PR linked to an agent session is monitored by the running bridge using the local
`gh` account. Observed current-head GitHub rollup failures, successes, and merges
arrive as durable FTown mail, including the PR and checks links. Pending checks are
typically polled at one minute and completed checks at five minutes; quota, auth or
offline delays apply, and changes between polls may not be observed. Clear the link
to stop future observations. Durable enqueue does not guarantee agent processing.
Already-stopped agents are not restarted; their mail remains
queued. A delivery admitted before a stop can finish during that stop. A result notification is a fact, not authorization to merge or take other
actions. Plain shell sessions are not monitored as agents.
