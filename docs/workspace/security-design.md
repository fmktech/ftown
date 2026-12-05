# Browser workspace enrollment and sessions

A workspace owner uses the offline recovery kit to authorize a dashboard origin in a version 4 root-signed delegation. The writer then issues single-installation invitations and signs membership changes. Replicas check the signed history and lease locally. A workspace that uses the earlier delegation keeps its existing enrollment policy.

## Installation identity

Each workspace has a separate ML-DSA-87 device key and application encryption endpoint in each browser profile and installed-app context. Tabs in the same profile and context reuse that enrollment. An account has its own stable WebAuthn user handle and independently revocable passkeys. A new installation proves possession of its device key and an account passkey, displays a comparison code, and waits for the writer's approval. The browser verifies its membership, the writer and the delegation in the returned signed roster before storing the enrollment.

Where supported, WebCrypto holds a non-extractable ML-DSA-87 key. The software backend wraps a device seed at rest using a non-extractable AES-GCM key and signs using OpenSSL in WebAssembly. The storage label describes the client's selected backend. The dashboard origin and the device OS are trusted. Code running at that origin can use the installation's key and read an open session.

## Connection and control

The rendezvous broker issues short-lived subscription credentials for a specific workspace and pair of addresses. An invitation can reach only its writer. The broker and relay see addressing, network timing and traffic volume. TLS 1.3 protects the session contents end to end. The browser pins the writer key from the invitation and pins the selected bridge key and certificate from the verified roster on later connections.

The TLS profile uses SecP384r1MLKEM1024, ML-DSA-87 and TLS_AES_256_GCM_SHA384. A signature over a TLS exporter authenticates the installation to the bridge. A user-verified WebAuthn assertion binds the account unlock to the device, bridge and session. The issuing bridge signs a receipt that includes the original passkey assertion. The enrolled installation can present it on another authenticated connection in the same workspace for up to 12 hours. The receiving bridge checks the issuer, installation, account credential and workspace generation against its roster, verifies the original assertion, and bounds the remaining time by its own lease. Reconnecting leaves the original expiry in effect. The existing encrypted command, event and terminal handlers also check the authenticated endpoint.

The initial session uses the relay. The peers exchange WebRTC signaling inside it, then establish fresh TLS and prove the same device identity on the data channel. The dashboard can return to the encrypted relay when the direct connection is lost. The terminal requests a new screen when it reattaches. A write with uncertain delivery is left for the user to check.

## Changes in authority

The enrollment writer publishes relay grants scoped to current members and invitations. It retires spent invitation grants and grants for revoked devices. Bridges enforce their signed roster even during the lifetime of a relay credential. Removing a device closes its live sessions when a bridge learns of the removal. Revoking a credential closes unlock windows opened with that credential. A partitioned bridge can use its last valid lease until expiry. Enrolling new installations and changing the roster require an available writer.

See the [workspace runbook](../runbooks/bridge-workspace.md) for enrollment, expected connectivity and revocation.
