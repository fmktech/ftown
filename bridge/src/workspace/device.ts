import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  randomBytes,
  randomUUID,
  scryptSync,
  X509Certificate,
} from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { createSocket } from 'node:dgram';
import {
  bindLedgerIdentity,
  hasLegacyAccountState,
  loadOrCreateLedgerIdentity,
  readLedgerIdentity,
} from '../security/bridge/ledger-identity.js';
import { createPeerPqIdentity, loadPeerPqIdentity } from '../peer-pq-identity.js';
import { createRendezvousIdentity, workspaceRendezvousCryptoAvailable } from './rendezvous-crypto.js';
import { newSignalId, rendezvousCapabilityDigest, signalId } from './rendezvous-wire.js';
import { lanAddress, privateHost } from '../peer-lan-address.js';
import { workspaceGatewayOrigin } from './browser-invitation.js';
import { readCutoverFile } from './cutover-storage.js';
import { validAccountOrigin } from './pq/ledger-core.js';
import {
  activeWriter,
  applyBridgeRendezvousGrant,
  challenge,
  signPq,
  createSigningKey,
  current,
  digest,
  installWriter,
  get,
  peerLedgerVersions,
  put,
  transaction,
  readWorkspace,
  verifyWorkspaceState,
  LEDGER_VERSION,
  type WorkspaceSnapshot,
  type WorkspaceBundle,
  type WorkspaceMember,
  type WorkspacePolicy,
  type WriterHandoff,
} from './authority.js';

export function createPrivateFile(path: string, data: string): boolean {
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    }
    if (process.platform !== 'win32') {
      const dir = openSync(dirname(path), 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
    return true;
  } finally {
    unlinkSync(tmp);
  }
}
function privateFile(path: string, maxBytes = 64_000): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
  try {
    const mode = fstatSync(fd);
    if (!mode.isFile() || mode.size > maxBytes || (process.platform !== 'win32' && (mode.mode & 0o077) !== 0))
      throw new Error('Expected a private owner-only workspace file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
type KeyMaterial = { privateKey: string; publicKey: string };
const kemPath = (dir: string) => join(dir, 'security', 'workspace-rendezvous-key.json');
type RendezvousKeyMaterial = KeyMaterial & { secret?: string; digest?: string };
/** Digest of the last key file per path whose key pair was checked; the check is costly and the file rarely changes. */
const checkedKeyFiles = new Map<string, string>();
export function loadWorkspaceRendezvousKey(dir: string): RendezvousKeyMaterial | null {
  const path = kemPath(dir);
  if (!existsSync(path)) return null;
  const stored = privateFile(path);
  const material = JSON.parse(stored) as RendezvousKeyMaterial;
  const storedDigest = digest(stored);
  if (checkedKeyFiles.get(path) !== storedDigest) {
    const key = createPublicKey(material.privateKey);
    if (
      String(key.asymmetricKeyType) !== 'ml-kem-1024' ||
      key.export({ format: 'der', type: 'spki' }).toString('base64url') !== material.publicKey
    )
      throw new Error('Invalid stored rendezvous key');
    checkedKeyFiles.set(path, storedDigest);
  }
  // Older installations persisted a KEM key without a broker credential. The
  // companion file lets concurrent processes upgrade it without replacing the key.
  const credentialPath = path + '.grant';
  if (!material.secret && !material.digest && existsSync(credentialPath)) {
    const credential = JSON.parse(privateFile(credentialPath, 4096));
    if (credential.keyDigest !== digest(material.publicKey) || !signalId(credential.secret))
      throw new Error('Invalid stored rendezvous credential');
    material.secret = credential.secret;
    material.digest = rendezvousCapabilityDigest(credential.secret);
  }
  if (
    (material.secret !== undefined || material.digest !== undefined) &&
    (!signalId(material.secret) || rendezvousCapabilityDigest(material.secret) !== material.digest)
  )
    throw new Error('Invalid stored rendezvous credential');
  return material;
}
function prepareRendezvousKey(dir: string) {
  if (!workspaceRendezvousCryptoAvailable()) return null;
  let key = loadWorkspaceRendezvousKey(dir);
  if (!key) {
    createPrivateFile(kemPath(dir), JSON.stringify(createRendezvousIdentity()));
    key = loadWorkspaceRendezvousKey(dir);
  }
  if (key && !key.secret) {
    createPrivateFile(kemPath(dir) + '.grant', JSON.stringify({ keyDigest: digest(key.publicKey), secret: newSignalId() }));
    key = loadWorkspaceRendezvousKey(dir);
  }
  return key;
}

export async function writeBridgeGrantRequest(dir: string, path: string) {
  const state = readWorkspace(dir);
  const identity = await readLedgerIdentity(dir);
  const member = state?.members.find(m => m.role === 'bridge' && m.id === identity?.endpointId);
  const signer = loadPeerPqIdentity(dir);
  if (!state?.browserDevices || !member || !signer || member.certFingerprint !== signer.fingerprint256 ||
      identity?.accountId !== state.workspaceId || state.leaseUntil <= Date.now())
    throw new Error('Run this command on an active bridge in a browser-enabled workspace.');
  if (member.rendezvousGrantDigest) throw new Error('This bridge already has a rendezvous grant.');
  if (!workspaceRendezvousCryptoAvailable())
    throw new Error('Run ftown with a supported Node.js build with ML-KEM-1024 to enable hosted access.');
  if (member.rendezvousEncryptionKey && loadWorkspaceRendezvousKey(dir)?.publicKey !== member.rendezvousEncryptionKey)
    throw new Error('Restore the enrolled rendezvous key before continuing.');
  const key = prepareRendezvousKey(dir);
  if (!key?.digest) throw new Error('Could not prepare the local rendezvous key.');
  const body = { workspaceId: state.workspaceId, generation: state.generation, memberId: member.id,
    rendezvousEncryptionKey: key.publicKey, rendezvousGrantDigest: key.digest };
  const request = { body, signature: signPq(signer.key, challenge('bridge-rendezvous-grant', body)) };
  if (!createPrivateFile(path, JSON.stringify(request))) throw new Error('Request output already exists.');
  return { workspaceId: state.workspaceId, memberId: member.id, file: path };
}

export function approveBridgeGrantRequest(dir: string, file: string, kitPath: string, passphrase: string) {
  const request: unknown = JSON.parse(readCutoverFile(file, 24 * 1024, false).toString('utf8'));
  return applyBridgeRendezvousGrant(dir, readKit(kitPath, passphrase), request);
}

export async function defaultWorkspaceLan(destination?: {
  host: string;
  port: number;
}): Promise<{ host: string; port: number }> {
  let host: string | undefined;
  if (destination && privateHost(destination.host)) {
    const socket = createSocket(destination.host.includes(':') ? 'udp6' : 'udp4');
    try {
      // UDP connect selects a local route without transmitting a datagram.
      host = await new Promise<string>((resolve, reject) => {
        socket.once('error', reject);
        socket.connect(destination.port, destination.host, () => resolve(socket.address().address));
      });
    } catch {
      /* Fall back to a local interface when the route isn't up yet. */
    } finally {
      socket.close();
    }
  }
  host ??=
    Object.values(networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === 'IPv4' && privateHost(i.address))?.address ?? '127.0.0.1';
  const port = Number(process.env.FTOWN_PEER_LAN_PORT ?? 47641);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('A persistent private peer port (1-65535) is required for workspace enrollment');
  return { host, port };
}
export async function localWorkspaceMember(
  dir: string,
  workspaceId: string,
  options: { label?: string; role?: 'bridge' | 'client'; lan?: { host: string; port: number }; browserGatewayOrigin?: string; lanOnly?: boolean } = {},
): Promise<WorkspaceMember> {
  const browserGatewayOrigin = options.browserGatewayOrigin === undefined ? undefined : workspaceGatewayOrigin(options.browserGatewayOrigin);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stored = await readLedgerIdentity(dir);
  if (
    (stored?.accountId && stored.accountId !== workspaceId) ||
    (!stored?.accountId && hasLegacyAccountState(dir))
  )
    throw new Error('Existing account identity; initialize a separate data directory');
  const ledger = stored ?? (await loadOrCreateLedgerIdentity(dir));
  if (options.lan && !lanAddress(options.lan))
    throw new Error('Expected a private IP address and port for the workspace peer listener');
  const pq = await createPeerPqIdentity(dir);
  const rendezvous = options.lanOnly ? null : prepareRendezvousKey(dir);
  const role = options.role ?? 'bridge';
  const lan = role === 'bridge' ? (options.lan ?? (await defaultWorkspaceLan())) : undefined;
  const path = join(dir, 'bridge-id');
  if (!existsSync(path)) createPrivateFile(path, randomUUID() + '\n');
  const bridgeId = readFileSync(path, 'utf8').trim();
  return {
    id: ledger.endpointId,
    role,
    label: options.label ?? hostname(),
    publicKey: new X509Certificate(pq.cert).publicKey
      .export({ type: 'spki', format: 'der' })
      .toString('base64url'),
    endpoint: {
      version: 1,
      id: ledger.endpointId,
      ownerId: workspaceId,
      kind: role === 'bridge' ? 'bridge' : 'browser',
      publicKey: ledger.endpointPublicKey,
    },
    authPublicKey: ledger.authPublicKey,
    certFingerprint: pq.fingerprint256,
    ...(rendezvous ? { rendezvousEncryptionKey: rendezvous.publicKey } : {}),
    ...(role === 'bridge'
      ? { bridgeId, ...(browserGatewayOrigin ? { browserGatewayOrigin } : {}), ...(rendezvous?.digest ? { rendezvousGrantDigest: rendezvous.digest } : {}) }
      : {}),
    ...(lan ? { lan } : {}),
  };
}
const kitDomain = 'ftown-workspace-v3/recovery-kit';
function wrappingKey(passphrase: string, salt: Buffer) {
  if (passphrase.length < 12 || passphrase.length > 2048)
    throw new Error('Use a recovery passphrase of at least 12 characters');
  return scryptSync(passphrase, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
}
function writeKit(path: string, passphrase: string, material: KeyMaterial): void {
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const aes = createCipheriv('aes-256-gcm', wrappingKey(passphrase, salt), iv);
  aes.setAAD(Buffer.from(kitDomain));
  const encrypted = Buffer.concat([aes.update(JSON.stringify(material)), aes.final()]);
  if (
    !createPrivateFile(
      path,
      JSON.stringify({
        version: 1,
        salt: salt.toString('base64url'),
        iv: iv.toString('base64url'),
        data: encrypted.toString('base64url'),
        tag: aes.getAuthTag().toString('base64url'),
      }),
    )
  )
    throw new Error('Recovery kit already exists');
}
function readKit(path: string, passphrase: string): KeyMaterial {
  const kit = JSON.parse(privateFile(path));
  if (kit.version !== 1) throw new Error('Invalid recovery kit version');
  try {
    const iv = Buffer.from(kit.iv, 'base64url'),
      salt = Buffer.from(kit.salt, 'base64url'),
      tag = Buffer.from(kit.tag, 'base64url');
    if (iv.length !== 12 || salt.length !== 16 || tag.length !== 16) throw new Error();
    const aes = createDecipheriv('aes-256-gcm', wrappingKey(passphrase, salt), iv);
    aes.setAAD(Buffer.from(kitDomain));
    aes.setAuthTag(tag);
    const material = JSON.parse(
      Buffer.concat([aes.update(Buffer.from(kit.data, 'base64url')), aes.final()]).toString(),
    ) as KeyMaterial;
    if (
      createPublicKey(material.privateKey).export({ type: 'spki', format: 'der' }).toString('base64url') !==
      material.publicKey
    )
      throw new Error();
    return material;
  } catch {
    throw new Error('Could not unlock and verify recovery kit');
  }
}
export async function initializeWorkspace(
  dir: string,
  kitPath: string,
  passphrase: string,
  mode: WorkspacePolicy,
  options: { label?: string; lan?: { host: string; port: number } } = {},
) {
  const old = readWorkspace(dir);
  if (old) {
    await bindLedgerIdentity(dir, old.workspaceId);
    return old;
  }
  kitPath = resolve(kitPath);
  interface Reservation {
    kitPath: string;
    stage: string;
    workspaceId: string;
    member: WorkspaceMember;
    mode: WorkspacePolicy;
  }
  // A reservation can only appear in this data directory after its bridge keys have been checked.
  let reserved = existsSync(join(dir, 'workspace-v3', 'trust.sqlite'))
    ? transaction(dir, (db) => get<Reservation>(db, 'initializing'))
    : null;
  if (!reserved) {
    if (existsSync(kitPath))
      throw new Error('Recovery kit already exists; use workspace recover with a verified checkpoint');
    const root = createSigningKey();
    const workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
    const member = await localWorkspaceMember(dir, workspaceId, { ...options,
      browserGatewayOrigin: mode === 'standard' ? process.env.FTOWN_WORKSPACE_BROWSER_ORIGIN : undefined });
    const stage = join(dirname(kitPath), '.ftown-recovery-' + randomUUID() + '.staging');
    writeKit(stage, passphrase, root); // encrypted, exclusively created, on the chosen recovery volume
    const attempted = { kitPath, stage, workspaceId, member, mode };
    try {
      reserved = transaction(dir, (db) => {
        const prior = get<Reservation>(db, 'initializing');
        if (prior) return prior;
        if (get(db, 'bundle'))
          throw new Error('Workspace was initialized concurrently. Run ftown init to inspect it.');
        put(db, 'initializing', attempted);
        return attempted;
      });
    } catch (error) {
      unlinkSync(stage);
      throw error;
    }
    if (reserved.stage !== stage) unlinkSync(stage);
  }
  if (reserved.kitPath !== kitPath)
    throw new Error('Finish the pending initialization with its original recovery kit path');
  if (!existsSync(kitPath)) {
    // The finished kit is published before the authority is activated, and the reservation survives a crash.
    const encrypted = privateFile(reserved.stage);
    createPrivateFile(kitPath, encrypted);
  }
  const root = readKit(kitPath, passphrase);
  if (digest(Buffer.from(root.publicKey, 'base64url')) !== reserved.workspaceId)
    throw new Error('Recovery kit does not match the pending workspace');
  if (existsSync(reserved.stage))
    try {
      unlinkSync(reserved.stage);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  const snapshot = installWriter(dir, root, reserved.member, reserved.mode);
  await bindLedgerIdentity(dir, reserved.workspaceId);
  return snapshot;
}
export async function recoverWorkspace(
  dir: string,
  kitPath: string,
  passphrase: string,
  checkpoint: WorkspaceBundle,
  options: { label?: string; lan?: { host: string; port: number } } = {},
) {
  const root = readKit(kitPath, passphrase),
    workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const previous = verifyWorkspaceState(checkpoint, workspaceId);
  const member = await localWorkspaceMember(dir, workspaceId, { ...options,
    browserGatewayOrigin: previous.policy === 'standard' ? process.env.FTOWN_WORKSPACE_BROWSER_ORIGIN : undefined });
  const snapshot = installWriter(dir, root, member, previous.policy, checkpoint);
  await bindLedgerIdentity(dir, workspaceId);
  return snapshot;
}

export async function acceptWorkspaceHandoff(
  dir: string,
  kitPath: string,
  passphrase: string,
  handoff: WriterHandoff,
) {
  const root = readKit(kitPath, passphrase),
    workspaceId = digest(Buffer.from(root.publicKey, 'base64url'));
  const previous = verifyWorkspaceState(handoff.checkpoint, workspaceId);
  const enrolled = previous.members.find((m) => m.id === handoff.successor);
  if (!enrolled || enrolled.role !== 'bridge') throw new Error('Unknown successor');
  const local = await localWorkspaceMember(dir, workspaceId, { label: enrolled.label, lan: enrolled.lan,
    browserGatewayOrigin: enrolled.browserGatewayOrigin });
  if (local.id !== enrolled.id || local.publicKey !== enrolled.publicKey)
    throw new Error('This is not the designated successor');
  return installWriter(dir, root, local, previous.policy, handoff.checkpoint, handoff);
}

/** Reissues the current writer delegation as version 4, naming the dashboard origin trusted for browser devices. */
export async function authorizeBrowserDevices(
  dir: string,
  kitPath: string,
  passphrase: string,
  options: { origin: string; acknowledge?: string[] },
): Promise<WorkspaceSnapshot> {
  let rpId: string;
  try {
    rpId = new URL(options.origin).hostname;
  } catch {
    rpId = '';
  }
  if (!rpId || !validAccountOrigin(options.origin, rpId))
    throw new Error('Use the HTTPS origin of the dashboard, for example https://ftown.example.com');
  const { bundle, state } = transaction(dir, (db) => {
    activeWriter(db);
    const bundle = current(db);
    return { bundle, state: verifyWorkspaceState(bundle, bundle.delegation.body.workspaceId) };
  });
  const identity = await readLedgerIdentity(dir);
  const writer = state.members.find((m) => m.id === state.writerId);
  if (!writer || identity?.endpointId !== writer.id || identity.accountId !== state.workspaceId)
    throw new Error('Run this command on the enrollment bridge');
  if (state.browserDevices) {
    if (state.browserDevices.origin === options.origin) return state;
    throw new Error('Browser devices are already authorized for a different origin');
  }
  const peers = state.members.filter((m) => (m.role === 'bridge' || m.role === 'client') && m.id !== writer.id);
  const acknowledged = new Set(options.acknowledge ?? []);
  const unknown = [...acknowledged].filter((id) => !peers.some((m) => m.id === id));
  if (unknown.length)
    throw new Error('Not an enrolled bridge or client in this workspace: ' + unknown.join(', '));
  const versions = peerLedgerVersions(dir);
  const unconfirmed = peers.filter((m) => !acknowledged.has(m.id) && !((versions[m.id]?.version ?? 0) >= LEDGER_VERSION));
  if (unconfirmed.length)
    throw new Error(
      'These devices have not confirmed that they can read the updated workspace ledger:\n' +
        unconfirmed.map((m) => '  ' + m.label + ' (' + m.id + ')').join('\n') +
        '\nUpgrade ftown on each one and start it so it syncs with this bridge, or pass --acknowledge <endpoint-id> to accept that the device stops syncing until it is upgraded.',
    );
  const root = readKit(kitPath, passphrase);
  if (digest(Buffer.from(root.publicKey, 'base64url')) !== state.workspaceId)
    throw new Error('Recovery kit does not match this workspace');
  return installWriter(dir, root, writer, state.policy, bundle, undefined, {
    browserDevices: { version: 1, origin: options.origin, rpId },
    reissue: true,
  });
}
