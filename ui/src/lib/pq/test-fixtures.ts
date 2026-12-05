// Test-only: signed workspace bundles produced with Node's OpenSSL ML-DSA-87. Not imported by the app.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { generateEndpoint } from "../../../../bridge/src/security/crypto";
import { canonical, ledgerChallenge, type WorkspaceBundle, type WorkspaceMember } from "../../../../bridge/src/workspace/pq/ledger-core";

const hooks = { sha256: (bytes: Uint8Array) => new Uint8Array(createHash("sha256").update(bytes).digest()) };
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("base64url");

function signingKey(): { publicKey: string; privateKey: KeyObject } {
  const pair = (generateKeyPairSync as unknown as (type: string) => { publicKey: KeyObject; privateKey: KeyObject })("ml-dsa-87");
  return { publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url"), privateKey: pair.privateKey };
}
function signed<T>(body: T, privateKey: KeyObject) {
  return { body, signature: sign(null, ledgerChallenge(hooks, "record", body), privateKey).toString("base64url") };
}
function point(): string {
  const { x, y } = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url");
}
const fingerprint = () => [...randomBytes(32)].map(byte => byte.toString(16).toUpperCase().padStart(2, "0")).join(":");

async function member(workspaceId: string, role: "bridge" | "client", label: string): Promise<WorkspaceMember> {
  const endpoint = (await generateEndpoint(workspaceId, role === "bridge" ? "bridge" : "browser")).endpoint;
  return {
    id: endpoint.id, role, label, endpoint, publicKey: signingKey().publicKey, authPublicKey: point(), certFingerprint: fingerprint(),
    ...(role === "bridge" ? { bridgeId: "writer" } : {}),
  };
}

export interface RosterFixtures {
  workspaceId: string;
  /** Generation 1, no records. */
  genesis: WorkspaceBundle;
  /** Generation 1, revision 1: revokes the client. Extends genesis. */
  revoked: WorkspaceBundle;
  /** Generation 1, revision 1: adds another member instead. Conflicts with `revoked`. */
  conflicting: WorkspaceBundle;
  /** Generation 2 after `revoked`, but without the revocation. */
  recoveryDroppingRevocation: WorkspaceBundle;
  /** Generation 2 after `revoked`, keeping the revocation. */
  recovery: WorkspaceBundle;
}

export async function rosterFixtures(now = Date.now()): Promise<RosterFixtures> {
  const root = signingKey();
  const workspaceId = digest(Buffer.from(root.publicKey, "base64url"));
  const writerKey = signingKey();
  const writer = { ...await member(workspaceId, "bridge", "Bridge"), publicKey: writerKey.publicKey };
  const client = await member(workspaceId, "client", "Laptop");
  const other = await member(workspaceId, "client", "Desktop");

  function build(generation: number, members: WorkspaceMember[], revoked: string[], previous: { generation: number; revision: number; head: string } | null,
    ops: unknown[]): WorkspaceBundle & { head: string } {
    const delegation = { version: 3 as const, type: "writer" as const, workspaceId, generation, writerId: writer.id, writerPublicKey: writerKey.publicKey,
      policy: "strict" as const, members, revoked, previous };
    let head = digest(canonical(delegation));
    const records = ops.map((op, index) => {
      const body = { type: "membership" as const, workspaceId, generation, revision: index + 1, previous: head, op };
      head = digest(canonical(body));
      return signed(body, writerKey.privateKey);
    });
    const lease = { type: "lease" as const, workspaceId, generation, revision: ops.length, head, issuedAt: now, expiresAt: now + 3_600_000 };
    return { rootPublicKey: root.publicKey, delegation: signed(delegation, root.privateKey), records, lease: signed(lease, writerKey.privateKey), head } as never;
  }
  const strip = ({ head: _head, ...bundle }: WorkspaceBundle & { head: string }) => bundle as WorkspaceBundle;
  const genesis = build(1, [writer, client], [], null, []);
  const revoked = build(1, [writer, client], [], null, [{ type: "revoke", id: client.id }]);
  const conflicting = build(1, [writer, client], [], null, [{ type: "add", member: other }]);
  const previous = { generation: 1, revision: 1, head: revoked.head };
  const recoveryDroppingRevocation = build(2, [writer], [], previous, []);
  const recovery = build(2, [writer], [client.id], previous, []);
  return {
    workspaceId, genesis: strip(genesis), revoked: strip(revoked), conflicting: strip(conflicting),
    recoveryDroppingRevocation: strip(recoveryDroppingRevocation), recovery: strip(recovery),
  };
}
