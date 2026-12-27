"use client";

import { parseLocalWay, rememberLocalWay } from '@/lib/pq/local-dial';
import { useState, useEffect, useRef, useCallback } from "react";
import { Centrifuge } from "centrifuge";
import { v4 as uuidv4 } from "uuid";
import { accountChannel } from "@security/ledger/channels";
import type { MessageClient } from "@/lib/message-client";
import { SecureMessageClient } from "@/lib/secure-message-client";
import type { SecureEndpointRuntime } from "@/lib/secure-endpoint-runtime";
import { HybridTerminalTransport } from "@/lib/direct-transport/hybrid-terminal-transport";
import { clearConnectionHistory, recordConnectionEvent } from "@/lib/connection-history";
import { createCentrifugoTokenProvider } from "@/lib/centrifugo-token-provider";
import {
  DirectCommandMessage,
  TerminalTransportApi,
  isSignalMessage,
} from "@/lib/direct-transport/contract";

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

/**
 * Decodes the `exp` (seconds since epoch) claim of a JWT without verifying
 * its signature. Only used to decide whether to withhold an initial connect
 * token we already know the server would reject as expired — the server
 * remains the sole source of truth for validity.
 */
function decodeJwtExpMs(token: string): number | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const json = atob(padded);
    const claims = JSON.parse(json) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Asks for a bridge's direct address before giving up for this page load, and the pause before the n-th retry is n times this. */
const ADDRESS_ASK_ATTEMPTS = 5;
const ADDRESS_ASK_RETRY_MS = 3_000;

/** Clock-skew buffer so a token on the verge of expiry is treated as expired. */
const TOKEN_EXPIRY_SKEW_MS = 5_000;

function isTokenExpired(token: string): boolean {
  const expMs = decodeJwtExpMs(token);
  // Undecodable exp: let the server be the judge, don't preemptively drop it.
  if (expMs === null) return false;
  return expMs <= Date.now() + TOKEN_EXPIRY_SKEW_MS;
}

interface UseCentrifugoResult {
  client: MessageClient | null;
  /** The exact Centrifuge instance backing `client`; null exactly when `client` is. */
  rawClient: Centrifuge | null;
  status: ConnectionStatus;
  error: string | null;
  /** One HybridTerminalTransport per live connection; null while disconnected. */
  transport: TerminalTransportApi | null;
}

interface UseCentrifugoOptions {
  securityRuntime: SecureEndpointRuntime;
  tokenRefresher: () => Promise<string>;
  onUnauthorized: () => void;
}

export function useCentrifugo(
  token: string | null,
  centrifugoUrl: string | null,
  userId: string | null,
  options: UseCentrifugoOptions
): UseCentrifugoResult {
  // Destructured so the connect effect below depends on stable callback
  // identities, not a fresh options object literal every render.
  const securityRuntime = options.securityRuntime;
  const tokenRefresher = options.tokenRefresher;
  const onUnauthorized = options.onUnauthorized;

  const [status, setStatus] = useState<ConnectionStatus>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const [transport, setTransport] = useState<TerminalTransportApi | null>(null);
  const clientRef = useRef<Centrifuge | null>(null);
  const secureClientRef = useRef<SecureMessageClient | null>(null);
  const transportRef = useRef<TerminalTransportApi | null>(null);
  // Stable per-tab id for the lifetime of this hook instance (survives
  // reconnects; a fresh page load gets a fresh id).
  const clientIdRef = useRef<string>("");
  useEffect(() => { clearConnectionHistory(); }, [userId]);
  if (!clientIdRef.current) clientIdRef.current = uuidv4();

  const cleanup = useCallback(() => {
    secureClientRef.current?.dispose();
    secureClientRef.current = null;
    if (transportRef.current) {
      transportRef.current.dispose();
      transportRef.current = null;
      setTransport(null);
    }
    if (clientRef.current) {
      clientRef.current.disconnect();
      clientRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!token || !centrifugoUrl || !userId || !securityRuntime) {
      cleanup();
      setStatus("disconnected");
      return;
    }

    cleanup();

    // A stale initial token would just get rejected by the server (connect
    // error 109) before getToken kicks in on the retry — skip that wasted
    // round trip and let getToken mint a fresh one right away.
    const initialToken = isTokenExpired(token) ? "" : token;

    const getToken = createCentrifugoTokenProvider(initialToken, tokenRefresher);
    const client = new Centrifuge(centrifugoUrl, {
      token: initialToken,
      getToken,
    });

    client.on("connecting", (ctx) => {
      recordConnectionEvent("cloud connecting", { code: ctx.code });
      setStatus("connecting");
      setError(null);
    });

    client.on("connected", () => {
      recordConnectionEvent("cloud connected");
      setStatus("connected");
      setError(null);
    });

    client.on("disconnected", (ctx) => {
      recordConnectionEvent("cloud disconnected", { code: ctx.code, unauthorized: ctx.reason === "unauthorized" });
      if (ctx.reason === "unauthorized") {
        setStatus("error");
        setError("Solo access key expired.");
        onUnauthorized();
        return;
      }
      setStatus("disconnected");
      if (ctx.reason && ctx.reason !== "clean disconnect") {
        setError(`Disconnected: ${ctx.reason}`);
      }
    });

    client.on("error", (ctx) => {
      recordConnectionEvent("cloud error", { code: ctx.error.code, type: ctx.type });
      setStatus("error");
      setError(`Connection error: ${ctx.error.message}`);
    });

    clientRef.current = client;
    const secureClient = new SecureMessageClient(client, userId, securityRuntime);
    secureClientRef.current = secureClient;

    // Signaling/watch commands ride the same commands:rpc#{userId} channel
    // useSessions publishes RPCs on; publish directly on the client so no
    // second Subscription object is created for it (useSessions owns that).
    const commandsChannel = accountChannel("commands:rpc", userId);
    const publishCommand = (msg: DirectCommandMessage) => {
      secureClient.publish(commandsChannel, msg).catch(() => {});
    };

    const hybridTransport = new HybridTerminalTransport({
      centrifuge: secureClient,
      soloHub: securityRuntime.ownerId?.startsWith("solo:"),
      securityRuntime,
      userId,
      clientId: clientIdRef.current,
      publishCommand,
    });
    transportRef.current = hybridTransport;
    setTransport(hybridTransport);
    // A bridge on this machine is opened from its remembered localhost port right away, whatever the relay is doing. Approved
    // bridges may only become known after the ledger loads, so this runs again on every trust change (it skips bridges it has).
    const connectLocal = () => hybridTransport.connectRemembered(securityRuntime.pinnedBridges()
      .filter(pin => !["revoked", "key_changed"].includes(securityRuntime.state(pin.bridgeId).status)).map(pin => pin.bridgeId));
    connectLocal();
    // Each ready bridge is asked where it listens for connections made without signaling, and the answer is remembered, so the
    // next connection to it (after a reload, or with the relay down) needs no introduction. Discovering a gateway refreshes the address;
    // a failed ask (the bridge is still starting, or unreachable for a moment) is repeated a few times with a growing pause. A
    // bridge too old to know the command fails every time and ends with nothing remembered.
    const addressAsks = new Map<string, { done: boolean; asking: boolean; attempts: number; timer: ReturnType<typeof setTimeout> | null }>();
    const lastGatewayAsk = new Map<string, number>();
    const learnAddresses = (newlyReachable?: string) => {
      for (const pin of securityRuntime.pinnedBridges()) {
        const bridgeId = pin.bridgeId;
        const ask = addressAsks.get(bridgeId) ?? { done: false, asking: false, attempts: 0, timer: null };
        addressAsks.set(bridgeId, ask);
        const viaGateway = bridgeId === newlyReachable;
        if (viaGateway && Date.now() - (lastGatewayAsk.get(bridgeId) ?? -Infinity) >= 60_000) {
          if (ask.timer) clearTimeout(ask.timer);
          ask.timer = null;
          ask.attempts = ask.asking ? 1 : 0;
          ask.done = false;
          lastGatewayAsk.set(bridgeId, Date.now());
        }
        if (ask.done || ask.asking || ask.timer || ask.attempts >= ADDRESS_ASK_ATTEMPTS || (!secureClient.hasPeerRoute(bridgeId) && securityRuntime.state(bridgeId).status !== "ready")) continue;
        ask.asking = true; ask.attempts++;
        const retry = () => {
          ask.asking = false;
          if (ask.attempts >= ADDRESS_ASK_ATTEMPTS || transportRef.current !== hybridTransport) return;
          ask.timer = setTimeout(() => { ask.timer = null; learnAddresses(); }, ADDRESS_ASK_RETRY_MS * ask.attempts);
        };
        void secureClient.request({ type: "get_direct_address", requestId: crypto.randomUUID(), payload: { bridgeId } }).then(response => {
          const { success, data } = (response && typeof response === "object" ? response : {}) as { success?: unknown; data?: unknown };
          if (success !== true || !data || typeof data !== "object" || (data as { bridgeId?: unknown }).bridgeId !== bridgeId) { retry(); return; }
          ask.asking = false; ask.done = true;
          const { address, localTicket } = data as { address?: unknown; localTicket?: unknown };
          if (securityRuntime.accountManaged) rememberLocalWay(bridgeId, parseLocalWay(address, localTicket));
          if (transportRef.current === hybridTransport) hybridTransport.rememberAddress(bridgeId, address, (data as { localPort?: unknown }).localPort);
        }, retry);
      }
    };
    secureClient.setDirectCommands((...args) => hybridTransport.directCommand(...args), target => {
      hybridTransport.preferOwner(target);
      learnAddresses(target);
    });
    learnAddresses();
    const stopReachability = securityRuntime.accountManaged ? hybridTransport.onDirectCommandBridgesChange(ids => secureClient.setDirectCommandBridges(ids)) : undefined;
    const stopEvents = securityRuntime.accountManaged ? secureClient.dashboardEvents() : undefined;
    const stopConnectLocal = securityRuntime.onChange(() => { connectLocal(); learnAddresses(); });

    // Inbound signaling (webrtc_answer/webrtc_ice/webrtc_close) arrives as
    // publications on this same commands:rpc#{userId} channel. useSessions
    // owns the Subscription object for it (Centrifuge allows only one per
    // channel per client) — get-or-create here so this listener is attached
    // regardless of which hook's effect runs first, and useSessions is made
    // tolerant of a pre-existing Subscription on this channel (see
    // useSessions.ts). Only remove this specific listener on cleanup; never
    // unsubscribe/removeSubscription, since useSessions may still need it.
    const commandsSub =
      secureClient.getSubscription(commandsChannel) ?? secureClient.newSubscription(commandsChannel);
    const handleInboundSignal = (ctx: { data: unknown }) => {
      try {
        const data = ctx.data as { type?: string };
        if (isSignalMessage(data)) {
          hybridTransport.handleSignal(data);
        }
      } catch {
        // Malformed publication must not break the sessions command flow.
      }
    };
    commandsSub.on("publication", handleInboundSignal);

    client.connect();

    return () => {
      stopEvents?.(); stopReachability?.();
      stopConnectLocal();
      for (const ask of addressAsks.values()) if (ask.timer) clearTimeout(ask.timer);
      commandsSub.off("publication", handleInboundSignal);
      cleanup();
    };
  }, [token, centrifugoUrl, userId, cleanup, tokenRefresher, onUnauthorized, securityRuntime]);

  return {
    client: secureClientRef.current,
    rawClient: secureClientRef.current ? clientRef.current : null,
    status,
    error,
    transport,
  };
}
