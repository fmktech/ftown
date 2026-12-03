// Group by architectural responsibility. Feature-specific web views live with
// their feature except where the UI and bridge have distinct subsystems below.
export const groups = [
  { id: 'dashboard', label: 'Dashboard', description: 'Web app entry points, dashboard composition, bridge controls, service worker and shared view utilities.' },
  { id: 'workspace-ui', label: 'Session workspace', description: 'Browser session lists, terminals, session creation, inboxes, attention controls and their state.' },
  { id: 'project-ui', label: 'Project workspace', description: 'Browser views and hooks for project boards, tickets, discussions, settings and the project directory.' },
  { id: 'browser-transport', label: 'Browser transport', description: 'Browser bridge discovery, command delivery, relay subscriptions, direct connections and keepalives.' },
  { id: 'browser-identity', label: 'Browser identity', description: 'Browser pairing, passkeys, local identity, account ledger replicas and device management views.' },
  { id: 'web-api', label: 'Web API & storage', description: 'Next.js API endpoints, middleware, account storage, server authentication, registration and push delivery.' },
  { id: 'cli', label: 'FTown CLI', description: 'Command entry points, argument handling, output formatting and the local API client.' },
  { id: 'bridge', label: 'Bridge control', description: 'Bridge startup and composition, command dispatch, the local API, host resources and shared host utilities.' },
  { id: 'sessions', label: 'Session runtime', description: 'Session lifecycle and persistence, terminal processes and output, shell selection, scheduling and worktrees.' },
  { id: 'coordination', label: 'Worker coordination', description: 'Worker boards, plans, briefs, session cards, attention routing, mail and peer team state.' },
  { id: 'projects', label: 'Project database', description: 'Bridge project boards, tickets, discussion delivery, database migration between hosts and notifications.' },
  { id: 'transfer', label: 'Files & instructions', description: 'Folder snapshots and transfers, transfer journals and synchronized bridge and global instructions.' },
  { id: 'preview', label: 'Session previews', description: 'Preview file handling, asset bundling, HTML and Markdown rendering, interaction and preview chat.' },
  { id: 'review', label: 'Pull requests', description: 'GitHub pull request tracking and reviews, changed files, diffs and browser review state.' },
  { id: 'harness', label: 'Harness integrations', description: 'Provider adapters, hooks, harness-specific setup, registered profiles, usage collection and environment handling.' },
  { id: 'quota', label: 'Quota & routing', description: 'Provider quota and model collectors, routing configuration, snapshots and the browser routing editor.' },
  { id: 'bridge-transport', label: 'Bridge transport', description: 'Centrifugo, addressed WebRTC connections, peer links, outbound routing and delivery.' },
  { id: 'bridge-identity', label: 'Identity & ledger core', description: 'Account ledger and cryptographic primitives shared with the browser, bridge identity, pairing and revocation.' },
  { id: 'install', label: 'Install & update', description: 'Bridge installation, setup readiness, migrations, managed assets and update orchestration.' },
  { id: 'solo', label: 'Solo hosting', description: 'Standalone hub and panel processes, loopback access and the browser client for Solo mode.' },
  { id: 'contracts', label: 'Types & protocols', description: 'Message and data model definitions, protocol constants and validators, including feature wire contracts.' },
];

function bridgeGroup(path) {
  if (path.startsWith('protocol/')) return 'contracts';
  // Shared wire contracts take precedence over the feature that owns their directory.
  if (/(?:^|\/)(?:contract(?:-[bc])?|types|wire-types|protocol)\.ts$|(?:-protocol|-runtime-contract)\.ts$/.test(path)) return 'contracts';
  if (path.startsWith('solo/')) return 'solo';
  if (path.startsWith('security/')) return 'bridge-identity';
  if (path.startsWith('direct-transport/')) return 'bridge-transport';
  if (path.startsWith('coordination/')) return 'coordination';
  if (path.startsWith('quota/')) return 'quota';
  if (/(?:-cli|-commands)\.ts$|^cli-|^harness-format\.ts$/.test(path) && path !== 'agent-commands.ts' && path !== 'project-board-commands.ts') return 'cli';
  if (/^(?:project-|board-columns|ticket-notification)/.test(path)) return 'projects';
  if (/^(?:folder-|instructions\.ts)/.test(path)) return 'transfer';
  if (/^(?:preview-|session-preview)/.test(path)) return 'preview';
  if (/^pull-request-/.test(path)) return 'review';
  if (/^(?:attention-|mail-|native-mail|remote-child-plan|session-board|push-notifier)/.test(path)) return 'coordination';
  if (/^(?:identity-reset|ledger-|revocation-|revoked-)/.test(path)) return 'bridge-identity';
  if (/^(?:centrifugo-client|outbound-pipeline|peer-|relay-token|token-provider)/.test(path)) return 'bridge-transport';
  if (/^(?:install|setup|retired-|ensure-ftown-path|production-dependencies|bridge-update|update-)/.test(path)) return 'install';
  if (/^(?:accounts|agent-commands|antigravity-|ask-question-hook|claude-|codex-installer|cursor-hook|grok-hook|harness-|hook-|jsonl-fold-cache|muse-plugin|native-session-list|opencode-plugin|pi-extension|provider-env|usage-collector)/.test(path)) return 'harness';
  if (/^(?:create-ftown-session|remove-ftown-session|direct-shell|session-|spawn-stagger|terminal-|tmux|worktrees|xterm-theme)/.test(path)) return 'sessions';
  if (/^(?:index|bridge-instance|bounded-regex|browser-access|command-rpc|config-dirs|file-stamp|ftown-home|gzip|host-resources|local-api-server|wsl2|zod-compat)\.ts$/.test(path)) return 'bridge';
  throw new Error(`Assign an architectural subsystem to bridge/src/${path}`);
}

function webGroup(path) {
  if (path === 'types.ts' || path.startsWith('types/') || /(?:-contract|-protocol|-types|\/contract)\.ts$/.test(path)) return 'contracts';
  if (path.startsWith('app/api/') || path === 'middleware.ts') return 'web-api';
  if (/^lib\/(?:account-ledger-store|account-limits|auth-nonce-store|auth(?:\.config)?|bounded-json|client-ip|db)\.ts$/.test(path) ||
      /^lib\/(?:device-display-name-store|ledger-auth|ledger-limits|login-rate-limit|pair-mailbox-store|public-origin)\.ts$/.test(path) ||
      /^lib\/(?:push(?:-store)?|registration|relay-auth|relay-jwt|request-origin|secrets)\.ts$/.test(path)) return 'web-api';

  if (path.startsWith('app/local/') || path.startsWith('components/local/') ||
      /^lib\/(?:local-advert|local-browser-client|solo-client)\./.test(path)) return 'solo';

  if (/^app\/(?:login|pair)\//.test(path) ||
      /^components\/(?:BrowserInvitation|DeviceDisplayNameEditor|EncryptionDiagram|ForkResolution|ReplicaAgreement|Security|UnsavedRemovalRetry)/.test(path) ||
      /^hooks\/use(?:AccountSecurity|BrowserIdentity|DeviceDisplayNames|Ledger)/.test(path) ||
      /^lib\/(?:auth-mode|browser-identity|checkpoint-mac|device-auth-key|ledger-|passkey|secure-endpoint-runtime|security-(?:presentation|store)|signed-out-flag)/.test(path)) return 'browser-identity';

  if (/^components\/Project|^hooks\/useProject/.test(path)) return 'project-ui';
  if (/^components\/(?:PullRequest|pr-review\/)|^hooks\/use(?:PrViewedFiles|PullRequest)|^lib\/(?:pr-diff|pull-request)/.test(path)) return 'review';
  if (/^components\/Preview|^hooks\/use(?:Preview|SessionPreview)|^lib\/(?:preview-|session-preview)/.test(path)) return 'preview';
  if (/^components\/ModelRouting|^hooks\/useModelRouting|^lib\/model-routing/.test(path)) return 'quota';

  if (path.startsWith('app/connect/') ||
      /^components\/(?:ConnectionDiagnostics|CloudConnectionNotice)/.test(path) ||
      /^hooks\/use(?:BridgeIdentities|BridgeRpc|Bridges|Centrifugo|PeerRoutes)\./.test(path) ||
      /^lib\/(?:direct-transport\/|bridge-command|centrifugo-token-provider|cloud-local-access|connection-history|message-client|secure-message-client)/.test(path)) return 'browser-transport';

  if (/^components\/(?:Attention|ChildrenAttention|ClaudeSessionPicker|CursorSessionPicker|HarnessIcon|MobileControlBar|NewSession|Session|Terminal)/.test(path) ||
      /^hooks\/use(?:AllSessionEvents|Session|Terminal)/.test(path) ||
      /^lib\/(?:format-usage|hook-events|live-usage-polling|session-|terminal-)/.test(path)) return 'workspace-ui';
  // Remaining pages, presentation components and hooks are dashboard composition.
  if (/^(?:app|components|hooks)\//.test(path) || /^lib\/(?:StatusDot|bridge-label|bridge-order|copy-text|host-resources|relative-time|sidebar-width|use-persistent-state)\./.test(path)) return 'dashboard';
  throw new Error(`Assign an architectural subsystem to ui/src/${path}`);
}

export function groupOf(path) {
  if (path.startsWith('bridge/src/')) return bridgeGroup(path.slice('bridge/src/'.length));
  if (path.startsWith('ui/src/')) return webGroup(path.slice('ui/src/'.length));
  if (path.startsWith('ui/public/')) return 'dashboard';
  if (/^bridge\/(?:claude-mod|hooks|muse-plugin|opencode-plugin|pi-extension|skills)\//.test(path)) return 'harness';
  if (path.startsWith('bridge/bin/')) return 'cli';
  throw new Error(`Assign an architectural subsystem to ${path}`);
}
