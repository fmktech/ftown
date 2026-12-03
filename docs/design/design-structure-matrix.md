# FTown design structure matrix

Source snapshot [da3f1ae4](https://github.com/fmktech/ftown/tree/da3f1ae4168e412dc6dafeecb20473f9522cd9de). 435 production source files, 21 subsystems and 1336 direct file pairs, including 844 across subsystem boundaries. Of the 1336 pairs, 946 contain a value import and 390 are explicitly type-only.

Rows depend on columns. Each cell counts distinct ordered source-file pairs. Repeated imports of the same file count once. A pair is type-only when every reference is explicitly type-only. The diagonal counts pairs within the same subsystem. Zero means no detected direct import. The counts describe static dependencies.

Tracked production JavaScript and TypeScript in the bridge, browser and web API, shipped harness adapters and service worker. Counts cover literal imports, re-exports and require calls that resolve to another in-scope file. Computed module names, external packages, tests and chaos tooling, styles, schemas, shell scripts and deployment tooling are outside the production matrix. Unmarked imports used solely as TypeScript types are counted with value imports.

Open [the interactive matrix](./design-structure-matrix.html) in a browser or FTown preview to filter type-only dependencies and inspect the source for each cell. GitHub displays the HTML source.

## Dependency matrix

File pairs per cell — · zero, 🟨 1, 🟧 2–4, 🟥 5–15, 🟪 16+.

| Importing subsystem ↓ / imported subsystem → | 01 | 02 | 03 | 04 | 05 | 06 | 07 | 08 | 09 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 |
|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 01 Dashboard | 🟪 **25** | 🟥 15 | 🟧 2 | 🟥 11 | 🟪 16 | 🟧 3 | · | · | · | · | · | · | 🟧 2 | 🟧 2 | · | 🟨 1 | · | · | · | 🟨 1 | 🟥 11 |
| 02 Session workspace | 🟥 14 | 🟪 **42** | 🟧 2 | 🟥 14 | · | · | · | · | · | 🟧 2 | · | · | 🟥 7 | 🟥 6 | · | · | · | 🟥 5 | · | · | 🟪 36 |
| 03 Project workspace | · | · | 🟥 **10** | · | · | · | · | · | · | · | 🟧 2 | · | · | · | · | · | · | · | · | · | 🟥 6 |
| 04 Browser transport | 🟨 1 | · | · | 🟪 **16** | 🟥 9 | · | · | · | · | · | · | · | · | · | · | · | 🟧 2 | 🟥 9 | · | · | 🟥 13 |
| 05 Browser identity | · | · | · | · | 🟪 **45** | 🟧 4 | · | · | · | · | · | · | · | · | · | · | · | 🟥 15 | · | 🟨 1 | 🟪 21 |
| 06 Web API & storage | 🟧 2 | · | · | · | 🟧 4 | 🟪 **65** | · | · | · | · | · | · | · | · | · | · | · | 🟧 3 | · | 🟨 1 | 🟥 7 |
| 07 FTown CLI | · | · | · | · | · | · | 🟪 **49** | 🟥 6 | 🟨 1 | 🟧 4 | 🟧 3 | 🟨 1 | 🟨 1 | 🟨 1 | 🟥 8 | 🟪 18 | · | 🟧 3 | 🟥 8 | · | 🟪 20 |
| 08 Bridge control | · | · | · | · | · | · | 🟧 2 | 🟥 **13** | 🟪 26 | 🟪 27 | 🟥 9 | 🟧 4 | 🟧 2 | 🟥 5 | 🟥 10 | 🟧 2 | 🟥 13 | 🟪 18 | 🟥 14 | 🟧 4 | 🟪 28 |
| 09 Session runtime | · | · | · | · | · | · | · | 🟧 3 | 🟪 **26** | 🟧 2 | · | · | 🟧 2 | 🟨 1 | 🟪 16 | · | 🟧 2 | · | 🟧 4 | · | 🟪 20 |
| 10 Worker coordination | · | · | · | · | · | · | · | 🟧 2 | 🟧 3 | 🟪 **22** | · | · | · | 🟨 1 | 🟨 1 | · | 🟧 3 | · | · | · | 🟪 38 |
| 11 Project database | · | · | · | · | · | · | · | · | · | 🟨 1 | 🟥 **7** | · | · | · | · | · | 🟧 3 | 🟧 2 | · | · | 🟥 11 |
| 12 Files & instructions | · | · | · | · | · | · | · | 🟨 1 | · | · | · | 🟧 **2** | · | · | · | · | 🟨 1 | · | · | · | 🟨 1 |
| 13 Session previews | · | 🟧 3 | · | 🟧 4 | · | · | · | 🟨 1 | · | · | · | · | 🟥 **7** | · | · | · | · | · | · | · | 🟥 13 |
| 14 Pull requests | 🟧 2 | 🟨 1 | · | 🟧 4 | · | · | · | · | 🟧 2 | 🟨 1 | · | · | · | 🟪 **21** | · | · | · | · | · | · | 🟪 28 |
| 15 Harness integrations | · | · | · | · | · | · | 🟨 1 | 🟥 5 | 🟥 5 | · | · | · | · | · | 🟥 **11** | · | · | · | 🟧 3 | · | 🟥 8 |
| 16 Quota & routing | · | · | · | · | · | · | 🟨 1 | 🟥 6 | 🟨 1 | · | · | · | · | · | · | 🟥 **10** | · | · | · | · | 🟪 24 |
| 17 Bridge transport | · | · | · | · | · | · | · | · | 🟨 1 | · | · | · | · | · | · | · | 🟥 **12** | 🟥 15 | 🟨 1 | · | 🟪 22 |
| 18 Identity & ledger core | · | · | · | · | · | · | · | 🟧 3 | · | · | · | · | · | · | · | · | 🟧 4 | 🟪 **57** | 🟨 1 | · | 🟪 35 |
| 19 Install & update | · | · | · | · | · | · | 🟨 1 | 🟧 3 | · | · | · | 🟨 1 | · | · | 🟥 11 | · | · | 🟧 2 | 🟥 **15** | · | 🟥 7 |
| 20 Solo hosting | 🟧 2 | · | · | 🟨 1 | 🟨 1 | · | · | · | · | · | · | · | · | · | · | · | · | 🟨 1 | · | 🟥 **6** | 🟥 7 |
| 21 Types & protocols | · | · | · | · | · | · | · | · | · | 🟧 3 | 🟨 1 | · | · | 🟨 1 | 🟨 1 | · | · | · | · | · | 🟪 **31** |

## Reading the results

- Across the web and bridge packages, 109 file pairs point from ui/ into bridge/ (including 57 explicit type-only pairs). 0 point from bridge/ into ui/.
- Worker coordination → Types & protocols is the largest cross-subsystem cell, with 38 distinct file pairs.
- Types & protocols has the widest reach. 228 distinct files outside the subsystem import it.
- Value imports form 1 multi-subsystem strongly connected component and 3 multi-file strongly connected components. A subsystem cycle can span different files on each side.

Each set below contains files that can reach one another through value imports.

- [ui/src/components/ForkResolution.tsx](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/components/ForkResolution.tsx), [ui/src/components/SecurityDevices.tsx](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/components/SecurityDevices.tsx), [ui/src/components/SecurityPanel.tsx](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/components/SecurityPanel.tsx)
- [bridge/src/local-pair-cli.ts](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/local-pair-cli.ts), [bridge/src/security-cli.ts](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/security-cli.ts)
- [ui/src/lib/auth.ts](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/auth.ts), [ui/src/lib/ledger-auth.ts](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/ledger-auth.ts)

## Subsystem boundaries

| Subsystem | Files | Responsibility |
|---|---:|---|
| 01 Dashboard | 30 | Web app entry points, dashboard composition, bridge controls, service worker and shared view utilities. |
| 02 Session workspace | 34 | Browser session lists, terminals, session creation, inboxes, attention controls and their state. |
| 03 Project workspace | 8 | Browser views and hooks for project boards, tickets, discussions, settings and the project directory. |
| 04 Browser transport | 17 | Browser bridge discovery, command delivery, relay subscriptions, direct connections and keepalives. |
| 05 Browser identity | 30 | Browser pairing, passkeys, local identity, account ledger replicas and device management views. |
| 06 Web API & storage | 33 | Next.js API endpoints, middleware, account storage, server authentication, registration and push delivery. |
| 07 FTown CLI | 27 | Command entry points, argument handling, output formatting and the local API client. |
| 08 Bridge control | 13 | Bridge startup and composition, command dispatch, the local API, host resources and shared host utilities. |
| 09 Session runtime | 20 | Session lifecycle and persistence, terminal processes and output, shell selection, scheduling and worktrees. |
| 10 Worker coordination | 21 | Worker boards, plans, briefs, session cards, attention routing, mail and peer team state. |
| 11 Project database | 7 | Bridge project boards, tickets, discussion delivery, database migration between hosts and notifications. |
| 12 Files & instructions | 4 | Folder snapshots and transfers, transfer journals and synchronized bridge and global instructions. |
| 13 Session previews | 12 | Preview file handling, asset bundling, HTML and Markdown rendering, interaction and preview chat. |
| 14 Pull requests | 19 | GitHub pull request tracking and reviews, changed files, diffs and browser review state. |
| 15 Harness integrations | 30 | Provider adapters, hooks, harness-specific setup, registered profiles, usage collection and environment handling. |
| 16 Quota & routing | 22 | Provider quota and model collectors, routing configuration, snapshots and the browser routing editor. |
| 17 Bridge transport | 16 | Centrifugo, addressed WebRTC connections, peer links, outbound routing and delivery. |
| 18 Identity & ledger core | 30 | Account ledger and cryptographic primitives shared with the browser, bridge identity, pairing and revocation. |
| 19 Install & update | 17 | Bridge installation, setup readiness, migrations, managed assets and update orchestration. |
| 20 Solo hosting | 12 | Standalone hub and panel processes, loopback access and the browser client for Solo mode. |
| 21 Types & protocols | 33 | Message and data model definitions, protocol constants and validators, including feature wire contracts. |

## Repository overview

Across product code, tests and tooling, 959 tracked JS/TS files have 2,846 directed file pairs. The seven areas below include files with no incoming or outgoing imports. Generated outputs, declaration files and the matrix generator are excluded.

File pairs per cell — · zero, 🟨 1, 🟧 2–4, 🟥 5–15, 🟪 16+.

| Importing area | Files | Bridge product | UI product | Bridge checks & tools | UI checks & tools | End-to-end | Chaos | Repository tooling |
|:---|---:|---:|---:|---:|---:|---:|---:|---:|
| Bridge product | 242 | 🟪 **783** | · | · | · | · | · | · |
| UI product | 193 | 🟪 109 | 🟪 **444** | · | · | · | · | · |
| Bridge checks & tools | 226 | 🟪 716 | · | 🟪 **23** | · | · | · | · |
| UI checks & tools | 140 | 🟪 85 | 🟪 277 | 🟥 9 | · | · | · | · |
| End-to-end | 71 | 🟥 10 | · | 🟨 1 | · | 🟪 **235** | · | · |
| Chaos | 76 | · | · | · | · | · | 🟪 **150** | · |
| Repository tooling | 11 | · | · | · | · | · | · | 🟧 **4** |

## Runtime connections

These selected runtime interactions are verified separately from the import counts.

| From | To | Interaction | Source |
|---|---|---|---|
| Browser dashboard | Next.js account API | HTTP GET reads the account ledger. HTTP POST submits an updated ledger. | [ledger-client.ts:595](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/ledger-client.ts#L595), [ledger-client.ts:1524](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/ledger-client.ts#L1524), [route.ts:54](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/app/api/account/ledger/route.ts#L54), [route.ts:82](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/app/api/account/ledger/route.ts#L82) |
| Next.js account API | PostgreSQL | The hosted account store uses the Neon client to read and write account ledger rows. | [route.ts:64](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/app/api/account/ledger/route.ts#L64), [db.ts:8](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/db.ts#L8), [account-ledger-store.ts:196](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/account-ledger-store.ts#L196), [account-ledger-store.ts:263](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/account-ledger-store.ts#L263) |
| Browser dashboard | Centrifugo | The dashboard opens a real-time connection, publishes commands and uses relay channels for terminal I/O when a direct connection is unavailable. | [useCentrifugo.ts:221](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/hooks/useCentrifugo.ts#L221), [useCentrifugo.ts:278](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/hooks/useCentrifugo.ts#L278), [hybrid-terminal-transport.ts:1414](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/direct-transport/hybrid-terminal-transport.ts#L1414), [hybrid-terminal-transport.ts:1507](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/direct-transport/hybrid-terminal-transport.ts#L1507) |
| Bridge daemon | Centrifugo | The bridge connects to the relay, joins bridge presence and publishes responses to WebRTC signaling. | [centrifugo-client.ts:278](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/centrifugo-client.ts#L278), [centrifugo-client.ts:553](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/centrifugo-client.ts#L553), [index.ts:726](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/index.ts#L726) |
| Browser dashboard | Bridge daemon | Direct terminal traffic can use a loopback WebSocket on the same computer or a WebRTC data channel across computers. | [loopback-peer.ts:77](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/direct-transport/loopback-peer.ts#L77), [loopback-server.ts:273](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/direct-transport/loopback-server.ts#L273), [webrtc-peer.ts:180](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/ui/src/lib/direct-transport/webrtc-peer.ts#L180), [peer-manager.ts:155](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/direct-transport/peer-manager.ts#L155) |
| Bridge daemon | Peer bridge | Cross-bridge control requests can travel over a WebRTC data channel or through the relay. Binary file transfers require a direct link. | [peer-link.ts:344](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/peer-link.ts#L344), [peer-control.ts:147](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/peer-control.ts#L147), [peer-control.ts:152](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/peer-control.ts#L152), [peer-control.ts:164](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/peer-control.ts#L164) |
| Project CLI | Project home bridge | Board commands use the local bridge HTTP API and resolve the project directory to target the bridge that owns the project. | [project-cli.ts:18](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-cli.ts#L18), [project-cli.ts:39](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-cli.ts#L39), [project-cli.ts:42](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-cli.ts#L42), [project-board-store.ts:467](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-board-store.ts#L467) |
| Project home bridge | Per-project SQLite database | The home bridge opens board.sqlite under the project ID. Board edits and discussions use this database. | [project-board-store.ts:251](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-board-store.ts#L251), [project-board-store.ts:253](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-board-store.ts#L253), [project-board-store.ts:351](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-board-store.ts#L351), [project-board-store.ts:472](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/project-board-store.ts#L472) |
| Bridge session runner | Local shell or harness process | A session gets a pseudo-terminal. The runner can attach to a tmux session or spawn the shell directly. | [tmux.ts:157](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/tmux.ts#L157), [claude-runner.ts:334](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/claude-runner.ts#L334), [claude-runner.ts:425](https://github.com/fmktech/ftown/blob/da3f1ae4168e412dc6dafeecb20473f9522cd9de/bridge/src/claude-runner.ts#L425) |

## Regenerate

From the repository root, install the pinned parser and regenerate both views.

```sh
npm ci --prefix bridge --ignore-scripts
node scripts/architecture/dsm.mjs
```

An optional directory argument selects where to write the HTML and Markdown. Subsystem assignments live in `scripts/architecture/dsm-groups.mjs`. Runtime citations are pinned to the revision at which they were reviewed.
