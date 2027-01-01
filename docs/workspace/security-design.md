# Browser workspace enrollment and sessions

A workspace owner uses the offline recovery kit to authorize a dashboard origin in a version 4 root-signed delegation. The writer then issues single-installation invitations and signs membership changes. Replicas check the signed history and lease locally. A workspace that uses the earlier delegation keeps its existing enrollment policy.

## Installation identity

Each workspace has a separate ML-DSA-87 device key and application encryption endpoint in each browser profile and installed-app context. Tabs in the same profile and context reuse that enrollment. An account has its own stable WebAuthn user handle and independently revocable passkeys. A new installation proves possession of its device key and an account passkey, displays a comparison code, and waits for the writer's approval. The browser verifies its membership, the writer and the delegation in the returned signed roster before storing the enrollment.

Where supported, WebCrypto holds a non-extractable ML-DSA-87 key. The software backend wraps a device seed at rest using a non-extractable AES-GCM key and signs using OpenSSL in WebAssembly. The storage label describes the client's selected backend. The dashboard origin and the device OS are trusted. Code running at that origin can use the installation's key and read an open session.

## Connection and control

The rendezvous broker issues short-lived subscription credentials for a specific workspace and pair of addresses. An invitation can reach only its writer. The broker and relay see addressing, network timing and traffic volume. TLS 1.3 protects the session contents end to end. The browser pins the writer key from the invitation and pins the selected bridge key and certificate from the verified roster on later connections.

The TLS profile uses SecP384r1MLKEM1024, ML-DSA-87 and TLS_AES_256_GCM_SHA384. A signature over a TLS exporter authenticates the installation to the bridge. A user-verified WebAuthn assertion binds the account unlock to the device, bridge and session. The issuing bridge signs a receipt that includes the original passkey assertion. The enrolled installation can present it on another authenticated connection in the same workspace for up to 30 days. The receiving bridge checks the issuer, installation, account credential and workspace generation against its roster, verifies the original assertion, and requires a current signed lease for access. Reconnecting leaves the original expiry in effect. The existing encrypted command, event and terminal handlers also check the authenticated endpoint.

The initial session uses the relay. The peers exchange WebRTC signaling inside it, then establish fresh TLS and prove the same device identity on the data channel. The dashboard can return to the encrypted relay when the direct connection is lost. The terminal requests a new screen when it reattaches. A write with uncertain delivery is left for the user to check.

### Forwarded bridge links

Two bridges without a link of their own can open a tunnel through a third bridge of the same workspace. That bridge must hold a pinned link of its own to each end, so a tunnel is always one hop. The ends run the pinned ML-DSA TLS session of a LAN link over it and check the fingerprint each already pins for the other. Without that pin there is no tunnel.

The carrying bridge is not a trust anchor. It gets no keys or plaintext, and a session it answers itself fails the pin. It does see which bridges talk, when and how much, and it can delay or drop the traffic.

Controls:

- Tunnel setup is accepted only from a bridge authenticated on a pinned link of its own, never over the relay or a forwarded link. Introductions follow the same rule.
- A direct connection refused by TLS, pin or policy puts the peer's identity in doubt. No forwarded link to that peer is then opened for 10 minutes, unless a later direct attempt ends with another outcome. Finding no way to signal an attempt is not an outcome and does not lift the refusal. A forwarded link that is already open has passed its own pin check and stays open.
- Each tunnel is bound to the exact links it was set up on, and closes when one of them closes or a member is removed.
- A carrying bridge holds at most 8 tunnels, 2 per pair and 4 per source. Each direction may have 2 MiB or 1024 frames unacknowledged. Setup and sends have time limits, and a tunnel without data for 15 minutes closes.
- A timer opens a forwarded link only while work waits for that peer: queued mail, ticket and discussion notices, an unfinished project move, or a question for a manager there. Retries of queued mail make no hosted signaling request. Periodic refreshes never open one and use an open one until they succeed once, with growing delays after a failure, so an unused one closes when idle. Failed forwarding backs off from 1 to 10 minutes per peer, except for user requests.
- Forwarding makes no broker or STUN request, and with `--local-only` it advertises no public address.
- `FTOWN_PEER_FORWARD=0` stops a bridge from carrying tunnels. It can still be an end of one.

### Port forwarding

A bridge can open a TCP port of another bridge in the same workspace on its own loopback. The listening side is managed only by the local CLI on that computer. The wire request is accepted only from an enrolled bridge, on a bridge link, with the control permission that enrolled bridges already have. Browsers, native clients and the relay are refused. Each forwarded connection is one request.

Controls:

- The wire path admits a request only on a bridge link, direct or forwarded. The local path admits a request only on the local HTTP listener from the local CLI. A query or another method is refused.
- A request uses the short replay window that folder transfers use, because every connection is one request. Requests do not use the control plane's cache.
- The receiving bridge connects only to its own loopback and takes no host from the request. It refuses a port that it uses itself.
- Each stream is bound to one exact link and closes when that link closes. A forwarded link carries the stream as any other traffic, and the carrying bridge gets no plaintext.
- Each direction may have 1 MiB or 1024 frames unacknowledged. A bridge holds at most 32 forwards, 128 streams per link and 256 in total.
- Logs name the bridge, the port and the reason. They never contain content.
- `FTOWN_PORT_FORWARD=0` stops a bridge from serving forwards. It can still open one.

## Changes in authority

The enrollment writer publishes relay grants scoped to current members and invitations. It retires spent invitation grants and grants for revoked devices. Bridges enforce their signed roster even during the lifetime of a relay credential. Removing a device closes its live sessions when a bridge learns of the removal. Revoking a credential closes unlock windows opened with that credential. A partitioned bridge can use its last valid lease until expiry. After expiry it may do one thing: ask an enrolled bridge for the current signed roster. Over the relay, question and answer are signed with the ML-DSA-87 device keys and encrypted to the recipient's ML-KEM-1024 key, under a context separate from connection offers. Only a bridge with a valid lease answers, and only to a bridge that its roster still names. The receiver verifies the workspace root, all signatures and the continuity of the list before it admits any peer. Enrolling new installations and changing the roster require an available writer.

See the [workspace runbook](../runbooks/bridge-workspace.md) for enrollment, expected connectivity and revocation.
