# Prompt recovery and public ICE — coordination

Scope: the five requirements in the parent task; one PR to main, no merge. No wire, ledger or TLS policy changes. Work only in this worktree; never modify the installed bridge or its data/processes. Tests use temporary data and ephemeral ports. Root owns all E2E/runtime, Git, package version/lock and CI operations.

## Frozen boundary proposal (review before implementation)

- `PeerLinkDialOptions` adds `discovery?: 'on-demand' | 'background' | 'user'`. `PeerControl.connectDirect/http` accept the same discovery union with unchanged default `on-demand`.
- `PeerLinksOptions` adds `now?: () => number` (monotonic, default performance.now) and `interfaces?: typeof networkInterfaces` (default node:os source). Backoff and user floor use `now`. Fingerprint is sorted/deduplicated non-internal IPv4 addresses and canonical IPv6 /64 network prefixes; no interface name or temporary IPv6 suffix. Never emit fingerprint.
- User calls coalesce before the floor check; at most one fresh forced attempt per peer each 10,000ms. Failed user attempts do not change automated backoff. Success clears automated backoff. Network fingerprint changes ignore/reset old exponential history, with no timer.
- `peer-link.ts` exports `PeerDialOutcome = 'no-signal' | 'no-path' | 'refused'`, `PeerDialResult = { outcome: PeerDialOutcome; at: number }` (`at` Unix ms for local presentation), and `PeerLinks.lastDial(peerBridgeId): PeerDialResult | undefined`. Success clears stale failure. PeerDirect exposes optional `lastDial` for compatibility with existing fakes.
- A dial tracks answer received, server-reflexive candidate present, and policy/TLS failure. No answer => no-signal; validated answer but ICE never opens => no-path; TLS/pin/policy rejection => refused. Async TLS channel errors after binding must distinguish refusal from ICE failure. Log only these categories, never arbitrary exception/SDP/IP/candidate data.
- Broker fallback after introduced no-signal; after introduced no-path only if the answer lacks `typ srflx`; no fallback after refused. Public ICE option applies to both attempts (never override local-only). Preserve peer validity/stopped checks.
- WorkspaceRendezvous.publicIceAllowed means `!localOnly`, independent of whether a broker exists. PeerControl passes that flag for introduction and broker, receiveIntroduction deliver passes same flag. Broker stays an optional signalling fallback.
- PeerSummary adds optional `lastDial?: PeerDialResult` only when probed. CLI displays `reachable, no direct path` if offline and lastDial is no-path aged >=0 and <600,000ms. Otherwise existing labels. No diagnostics expose network details.
- PeerControl adds `connectionError(target): string`, producing one plain sentence naming no-signal/no-path/refused; no-path suggests a shared LAN/VPN. Unknown outcome uses the existing generic connection sentence. http and transfer failures use this method, optional fallback in transfer fakes.
- Only folder send + remote status/cancel/discard and local CLI `/api/peers/http` forwarding pass user discovery. Automated timers, outbox, instructions, notifications and caches remain unchanged. Outbox intercept of inbox requests remains as-is.
- Shared STUN list adds Cloudflare; retain parallel gathering and bounded existing budget/quiet behavior. Tests prove one unreachable operator doesn't add serial delay. Check all UI consumers and CSP literals.

## Ownership and dependencies

All agents share `/Users/fkesheh/projects/ftown/.claude/worktrees/p2p-reach-fixes`. No agent may revert others, edit outside ownership, run Git mutations, installs, servers, CI or E2E. Escalate contract gaps to root. Unit/static checks allowed with isolated fixtures. No recursive delegation.

1. Contract reviewer: Tier 1, gpt-6.1-terra, xhigh; read-only. Review proposal against existing implementation for concrete omissions before freeze. Release on report.
2. A dial policy: Tier 1 development, gpt-6.1-terra, medium. Exclusive `bridge/src/peer-link.ts`, `bridge/src/peer-link.test.ts`. Consumes frozen proposal; produces options, diagnostics and fallback behavior. Test-first slices for forced retry/floor/coalescing, network invalidation/IPv6 normalization, classification/redaction, fallback eligibility and both public/local-only ICE arrays. `cd bridge && node --import tsx --test src/peer-link.test.ts`. Record red then green evidence per requirement, no new fixed sleeps.
3. B consumers/traversal: Tier 1 development, gpt-6.1-terra, medium. Exclusive `bridge/src/peer-control.ts`, `bridge/src/peer-control.test.ts`, `bridge/src/workspace/rendezvous.ts`, `bridge/src/workspace/rendezvous.test.ts`, `bridge/src/folder-transfer.ts`, `bridge/src/folder-transfer.test.ts`, `bridge/src/local-api-server.ts`, `bridge/src/local-api-server.test.ts`, `bridge/src/peers-cli.ts`, `bridge/src/peers-cli.test.ts`. Consumes A exported types (may work against frozen shapes concurrently); wires public ICE, user discovery and honest diagnosis. Test-first per #1/#3/#5. Existing APIs unchanged except listed optional fields/options. Preserve all authorization checks and delivery semantics. Run relevant isolated node tests for owned files only. Hand root exact runtime reproduction/checks.
4. C STUN: Tier 1 development, gpt-6.1-terra, medium. Exclusive `bridge/src/protocol/direct-transport.ts`, `bridge/src/direct-transport/peer-manager.test.ts`, `ui/src/lib/direct-transport/webrtc-peer.test.ts`, `ui/src/lib/pq/direct-carrier.test.ts`, README.md. May request exact additional STUN/CSP test files before editing. Test-first #4, add independent server, examine UI/CSP; update only changed Direct connections behavior. Unit/static tests only. No UI app changes expected.
5. Root is integration/landing owner, exclusively owns this note, package version files, generated build outputs, E2E resources and Git index/history. After writers release, independent read-only reviewer (Tier 2 gpt-6.1-sol max) reviews combined diff and test coverage. Route fixes to same writer, with explicit lease reacquisition. Root executes full bridge build/tests, UI tsc/unit tests, focused runtime as appropriate; opens/links PR and resolves CI failures with isolated reproductions.

Ownership validation: A/B/C exact sets are pairwise disjoint; no directory grants overlap. Additional test paths require approval in this note. No parallel shared-resource mutation.

## Handoffs and gates

Every worker reports changed files, red/green commands/results, limitations, and release of file/resource leases. No placeholders. Root records dispatch IDs/model/effort and status below; compile/typecheck alone isn't acceptance. Parent mail only after green PR (or escalation if blocked). Runtime, UI ES2017 typecheck and full required suites are completion gates.

## Pre-freeze review corrections

Reviewer `/root/contract_review` (Tier 1 gpt-6.1-terra xhigh) identified discovery propagation and success races. Freeze includes these corrections:
- Thread discovery through `PeerControl.link` to every ensure path. Coalescing an already running automated attempt is allowed and must not create another user dial.
- Clear diagnostics and automated backoff on any successful `notifyOpen`, including LAN/inbound. An overlapping failed outbound attempt must not overwrite an open link's success.
- Refused means locally observable policy/identity/negotiate failure or explicit TLS certificate verification failure. TLS setup and generic encrypted transport errors are not proof of refusal. Remote silent policy rejection cannot be distinguished from no-signal without changing the wire; retain this limitation. Preserve unsent versus unconfirmed HTTP delivery and transfer monitor status fallback; cancel failures still instruct action on recipient.
- Internally distinguish fallback eligibility from outcome: only actual signalling failure or answered ICE no-path without srflx permits broker retry. Local capacity/factory/gather/invalid description/policy failures must not launch redundant broker attempts.

Status: boundaries reviewed and frozen with corrections above.

Dispatch ledger:
- `/root/contract_review`: Tier 1 gpt-6.1-terra xhigh, completed read-only, lease released, retired (native completed state).
- `/root/dial_policy`: task A, Tier 1 gpt-6.1-terra medium, completed; exact A file lease released, no shared runtime resources; consumed frozen boundaries.
- `/root/consumers`: task B, Tier 1 gpt-6.1-terra medium, completed; exact B file lease released, no shared runtime resources; consumed frozen boundaries and A types. B's later outage-test-only lease is also released.
- `/root/stun`: task C, Tier 1 gpt-6.1-terra medium, completed; exact C file lease released, no shared runtime resources.
- Root owned completed dependency installs and all E2E resources. Worker B authored transfer/local-api tests but root executed tests that start services/databases. Existing peer-control/rendezvous integration tests also ran under root ownership.

Root evidence:
- Node v24.22.1; bridge/UI dependencies installed with task cache `/tmp/p2p-reach-npm-cache`; native DataChannel and PTY import successfully. Installed bridge untouched. Version bumped to 0.30.112 under root lease.
- Runtime environment has inherited FTOWN_DATA_DIR/FTOWN_BRIDGE_POINTER; all test commands unset them and FTOWN_SESSION_ID. No inherited database/deployment URL selectors. Tests use their temporary fixture stores and ephemeral ports.
- RED transfer: `cd bridge; env -u FTOWN_DATA_DIR -u FTOWN_BRIDGE_POINTER -u FTOWN_SESSION_ID node --import tsx --test --test-name-pattern='sender uses user discovery and reports the connection diagnosis' src/folder-transfer.test.ts` failed as intended: discovery undefined versus user at line 310. B authorized to implement slice.
- A initial handoff: 17/17 peer-link unit tests, tsc pass; forced retry recorded red, later slices originally added after implementation (method limitation retained). A reacquired its exact files for per-entry fingerprint race and honest local-failure diagnosis repairs with red-first evidence; also completes success-race and inbound ICE coverage. No overlapping writer.
- C accepted: shared Google+Cloudflare STUN list; browser regular and PQ consumers tested, bridge local-only tested; UI focused 18/18, bridge peer-manager 28/28. Missing-Cloudflare tests recorded red before list update. No STUN-specific CSP literals. C released all files and is completed/retired.
- `/root/review`: Tier 2 gpt-6.1-sol max; read-only independent combined runtime/coverage review. Completed/approved including final outage-test closure, no writable/resource lease, native completed/retired.
- B accepted handoff and retired: all B leases released. Red evidence for user discovery/introduced ICE, local CLI dispatch, recent no-path labels and root transfer test. Focused tests passed, root sender+monitor checks each 1/1. Monitor fixture failure corrected by simulating disconnect before status; production semantics unchanged.
- A repair handoff accepted and retired: per-entry network fingerprint race RED (2 dials vs expected 3), local setup misdiagnosis RED (no-path vs no-signal), async TLS fallback RED (1 retry vs 0); all repaired. Added both inbound/outbound ICE and LAN-success race coverage. Focused peer-link 22/22. Generic TLS transport failure suppresses broker fallback; explicit certificate verification remains refused. No wire/TLS policy changes.
- Root UI ES2017 `npx tsc --noEmit` passed. Full UI `npm test`: 131 files, 2147 tests passed. No UI executable changes beyond shared STUN list.
- All application writers stopped; root acquired build/test outputs and ephemeral runtime resources. Independent review approved with no open findings. Root owns final gate/PR/CI reporting.

Integration corrections (frozen amendment):
- Preserve first no-path if an older-peer broker fallback ends with no-signal; fallback success clears diagnosis and explicit refusal still wins. A recorded RED then GREEN22/22 for this repair.
- Add exported `PeerLinkRefusedError extends Error` with fixed safe message, to carry locally observed signalling policy denial (HTTP 401/403) from PeerControl into PeerLinks. No wire changes. A owns class and classification, B imports/throws it for these statuses. Generic signalling silence remains no-signal. Explicit HTTP denial must not be treated as nobody answering.
- HTTP no-route error is one plain sentence, preserving lowercase `request not sent` delivery semantics; use the connectionError sentence with trailing period replaced by `; request not sent.`.

Full-gate evidence / isolation correction:
- Bridge build (tsc) passed. First full run: 4008 tests, 3959 pass, 35 fail, 14 existing optional skips. Failure log includes real-home filesystem EPERM and sandbox stripping fixture mode 6755 to 755. Exact session-create reproduction passes with scratch home and project directory; mode test passes outside sandbox using temp home. No installed-bridge writes succeeded.
- Release suite first hit npm cache sandbox EPERM; targeted artifact reproduction and full release suite pass29/29 with task npm cache.
- Root repeated two actual peer-control failures in isolation: existing lowercase unsent assertion and stale detailed refusal log expectation. B reacquires only peer-control.ts/test for these and typed policy refusal wiring; A reacquires only peer-link.ts/test for typed classification. No overlap. Other B/C files remain released.
- A/B repairs complete and released, isolated peer-control reproductions2/2 passed, build passed. Reviewer closure approved, read-only lease released, native completed/retired.
- Root encrypted task-owned LocalApiServer smoke: harness status reports bridge up; temporary data and ephemeral listener cleaned up. First smoke assertion used the wrong JSON nesting; corrected harness observation passed without application changes.
- Full isolated-home, unsandboxed bridge run exposed one existing broker outage timing flake (3994 pass,1 fail,14 optional skips). Root proved jitter0 reproduces and jitter0.999 passes. Investigation gate completed in docs/investigations/2026-12-23-broker-outage-test-phase.md before edits. B reacquires ONLY `bridge/src/workspace/vercel-traffic-budget.test.ts` for deterministic timing precondition repair. No production broker changes. All other writers released. Root owns execution of its runtime test, repeated/parallel checks and final full suite.
- Outage-test repair accepted: B released lease; independent reviewer approved unchanged hourly bounds and strict cooldown assertions. Root low/high jitter checks repeated8/8 with concurrency4 passed; entire traffic-budget file6/6 passed; final bridge tsc passed. All native workers verified completed, no outstanding file/resource leases.

## Final local gates

- Bridge build and `tsc --noEmit`: passed. Full suite:4009 tests,3995 passed,14 optional skips,0 failures (111.38s). Command: `env -u FTOWN_DATA_DIR -u FTOWN_BRIDGE_POINTER -u FTOWN_SESSION_ID HOME=<task temporary home> FTOWN_PROJECT_DIR=<task temporary home>/projects npm_config_cache=<task temporary cache> node --import tsx --test --test-concurrency=4 'src/**/*.test.ts'`. Run outside filesystem sandbox after proving that it strips required fixture mode bits; no installed bridge data was used.
- UI ES2017 tsc: passed. UI unit suite:2147/2147 across131 files.
- Release unit suite:29/29; both npm names available at0.30.112. Diff whitespace check passed.
- Focused runtime includes real encrypted peer-control, transfer and local API tests in the full suite plus task-owned harness-status smoke; scratch API listener stopped and data removed.
- Limitations: remote silent rejection remains no-signal; generic TLS setup/transport failure is not proof of peer refusal. Original A follow-on tests were initially added after implementation, as disclosed above; subsequent concrete fixes each recorded red/green evidence. No external cross-NAT network topology was provisioned; ICE/fallback/zero-STUN policies use deterministic injected peers plus existing real local transport tests.
- Source/integration/verification workers are completed and retired. Root exclusively owns push, linked PR, CI monitoring and parent completion mail. CI outcomes remain authoritative on that PR; do not mark this FTown task done before all checks are green.
