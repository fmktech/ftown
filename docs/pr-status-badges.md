# Pull request status badges

Linked GitHub PRs show CI running, CI failed, CI cancelled, CI passed, Merged, Closed, or No checks in the session list and terminal header. Clicking the badge still opens the PR. A PR without checks is never shown as passed.

Status comes from the connected computer's GitHub CLI (`gh`) authentication. Tokens stay on that computer. If GitHub or the CLI is unavailable, the link still works; an existing result remains visible with a stale-status tooltip. Older bridges fall back to the plain PR link.

The dashboard requests statuses only while visible, online, and connected to an approved bridge. Requests are batched and cached on the bridge across browser tabs and sessions:

- At most one GitHub query per minute and 60 launches per rolling hour per bridge process, including failures; each query covers up to 20 due PRs.
- Open PRs refresh after a minute, so that the result of an older head does not stay after a push; closed PRs after an hour. Cached merged PRs do not refresh. A passed, failed or cancelled result counts as up to date for five minutes, because many PRs can take turns.
- Only the newest run of each check counts (`bridge/src/pull-request-checks.ts`): same name, workflow and event on the same head. A cancelled check gives way to any newer one that is not cancelled; a failed one only to a newer one that runs or has run, never to a skipped or cancelled one. GitHub's own rollup counts every run. Its word stands when it is not a failure, beyond 100 checks, and when the token may not read the workflow runs.
- A cancelled check that nothing replaced is told as "cancelled": `--require-green-pr` still refuses, but nothing has failed. A lower layer of a stack stays so when its Mac run was ended by the layer on top. Older dashboards show "CI unavailable" there.
- Two PRs with the same head commit share its checks.
- Missing authentication and connection errors back off for at least five minutes. GitHub rate-limit/reset signals and low remaining quota can delay refresh further.
- Cached results become stale locally without an extra GitHub request. Duplicate links on multiple connected computers use one deterministic available bridge in each dashboard.

GitHub counts GraphQL points, not just requests; query costs can vary. Limits above apply per bridge process, so multiple computers and other GitHub tools share the account's quota. The bounded in-memory cache resets when the bridge restarts. GitHub.com PRs are supported; GitHub Enterprise hosts are not queried.
