"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { v4 as uuidv4 } from "uuid";
import { Command, CommandResponse, BridgeExecPayload } from "@/types";
import { commandTimeoutError, type CommandDelivery, type MessageEvents, type MessagePublishOptions } from "@/lib/message-client";
import { isUpdating, UPDATING_MESSAGE } from "@/lib/bridge-updating";
import { accountChannel } from "@security/ledger/channels";

/** How long a request/response RPC waits before rejecting. */
const RPC_TIMEOUT_MS = 30_000;
const BRIDGE_STARTING_RETRY_DELAYS_MS = [250, 500, 1000, 2000];
/** An update waits up to 15 s for open changes before the restart, and longer for what goes through the computer. */
const BRIDGE_UPDATING_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000, 8000];

/** Matches centrifuge's SubscriptionState.Subscribed without importing centrifuge. */
const SUBSCRIBED_STATE = "subscribed";

export interface BridgeExecResponse {
  stdout: string;
  stderr?: string;
  exitCode?: number;
}

interface CommandResponseMessage {
  type: "command_response";
  response: CommandResponse;
  timestamp: string;
}

/**
 * Minimal structural view of a centrifuge Subscription — only what this hook
 * uses (mirrors the CentrifugoClientLike pattern in
 * lib/direct-transport/hybrid-terminal-transport.ts so tests can supply a mock
 * instead of a real Centrifuge client).
 */
export interface BridgeRpcSubscriptionLike {
  state: string;
  subscribe(): void;
  publish(data: unknown, options?: MessagePublishOptions): Promise<unknown>;
  /** The computers that are connected now, when the transport names them. */
  readyBridgeIds?(): readonly string[];
  on(event: "publication", listener: (ctx: { data: unknown; info?: { user?: string } }) => void): unknown;
  on(event: "subscribed", listener: (ctx: MessageEvents["subscribed"]) => void): unknown;
  off(event: "publication", listener: (ctx: { data: unknown; info?: { user?: string } }) => void): unknown;
  off(event: "subscribed", listener: (ctx: MessageEvents["subscribed"]) => void): unknown;
}

/** Minimal structural view of the Centrifuge client — only what this hook uses. */
export interface CentrifugoClientLike {
  readonly commandTimeoutMs?: number;
  newSubscription(channel: string): BridgeRpcSubscriptionLike;
  getSubscription(channel: string): BridgeRpcSubscriptionLike | null;
}

/**
 * Pure request/response correlation core behind useBridgeRpc, factored out of
 * the hook so the timeout/collect semantics are unit-testable without React.
 *
 * - `sendCommand` resolves with the FIRST response matching the requestId
 *   (success or failure alike) and rejects with "<type> timed out" after 30s.
 * - `sendCommandCollect` is the broadcast variant: it accumulates EVERY
 *   response for the requestId until `windowMs` closes (default 1500ms), so a
 *   fan-out command with no bridgeId (e.g. list_sessions) merges replies from all
 *   connected bridges instead of only the first responder.
 * - `bridgeExec` is the shell-exec convenience wrapper with its own
 *   requestId, resolving the response data on success.
 */
/** `timeoutMs`: for a command that is large for a slow line. */
export interface SendOptions { retryBridgeStarting?: boolean; timeoutMs?: number }

export interface RpcCore {
  handleResponse(response: CommandResponse): void;
  sendCommand(command: Command, options?: SendOptions): Promise<CommandResponse>;
  sendCommandCollect(command: Command, windowMs?: number): Promise<CommandResponse[]>;
  bridgeExec(command: string, workingDir: string, bridgeId: string): Promise<BridgeExecResponse>;
}

export function createRpcCore(publish: (command: Command, options?: MessagePublishOptions) => unknown, timeoutMs = RPC_TIMEOUT_MS): RpcCore {
  // First-response callbacks: resolve once, then self-delete.
  const pendingCallbacks = new Map<string, (response: CommandResponse) => void>();
  // Broadcast-collect callbacks: unlike pendingCallbacks (which resolves on
  // the FIRST response and deletes itself), these accumulate EVERY response
  // for a requestId until a time window closes — so a broadcast command can
  // merge replies from every connected bridge instead of silently dropping
  // all but the fastest.
  const collectingCallbacks = new Map<string, (response: CommandResponse) => void>();
  const publishSafely = (command: Command, options: MessagePublishOptions, onError: (error: unknown) => void): void => {
    try { void Promise.resolve(publish(command, options)).catch(onError); }
    catch (error) { onError(error); }
  };

  const handleResponse = (response: CommandResponse): void => {
    const cb = pendingCallbacks.get(response.requestId);
    if (cb) {
      pendingCallbacks.delete(response.requestId);
      cb(response);
    }

    // Broadcast collectors accumulate every bridge's reply (not deleted here;
    // the collect window clears them on timeout).
    const collector = collectingCallbacks.get(response.requestId);
    if (collector) collector(response);
  };

  const sendCommand = (command: Command, options: SendOptions = {}): Promise<CommandResponse> => {
    return new Promise((resolve, reject) => {
      const limit = options.timeoutMs ?? timeoutMs, cancellation = new AbortController(), deadline = Date.now() + limit;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let retryIndex = 0;
      let settled = false;
      let activeCommand = command;
      const delivery: CommandDelivery = {};
      let timeout: ReturnType<typeof setTimeout>;
      const onError = (error: unknown) => {
        if (settled) return;
        settled = true; clearTimeout(timeout); if (retryTimer !== undefined) clearTimeout(retryTimer);
        cancellation.abort(); pendingCallbacks.delete(activeCommand.requestId); reject(error);
      };
      const onResponse = (response: CommandResponse) => {
        const data = response.data && typeof response.data === "object" && !Array.isArray(response.data)
          ? response.data as Record<string, unknown> : undefined;
        const code = data?.code;
        const updating = isUpdating(data);
        const delay = (updating ? BRIDGE_UPDATING_RETRY_DELAYS_MS : BRIDGE_STARTING_RETRY_DELAYS_MS)[retryIndex];
        const retryable = data?.retryable === true && response.error === "Bridge is starting";
        if (options.retryBridgeStarting !== false && !response.success && code === "bridge_starting" && retryable && delay !== undefined && deadline - Date.now() > delay) {
          retryIndex++;
          // The owner confirmed it had not started this attempt.
          if (delivery.phase) delivery.phase = "queued";
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (settled) return;
            pendingCallbacks.delete(activeCommand.requestId);
            activeCommand = { ...command, requestId: uuidv4() };
            pendingCallbacks.set(activeCommand.requestId, onResponse);
            publishSafely(activeCommand, { deadline, signal: cancellation.signal, delivery }, onError);
          }, delay);
          return;
        }
        settled = true; clearTimeout(timeout); cancellation.abort(); 
        resolve({ ...response, ...(updating && options.retryBridgeStarting !== false && { error: UPDATING_MESSAGE }), requestId: command.requestId });
      };
      timeout = setTimeout(() => {
        settled = true; if (retryTimer !== undefined) clearTimeout(retryTimer);
        cancellation.abort();
        pendingCallbacks.delete(activeCommand.requestId);
        reject(commandTimeoutError(command.type, delivery));
      }, limit);

      pendingCallbacks.set(activeCommand.requestId, onResponse);
      publishSafely(activeCommand, { deadline, signal: cancellation.signal, delivery }, onError);
    });
  };

  const sendCommandCollect = (command: Command, windowMs = 1500): Promise<CommandResponse[]> => {
    return new Promise((resolve) => {
      const cancellation = new AbortController();
      const responses: CommandResponse[] = [];
      collectingCallbacks.set(command.requestId, (resp) => {
        responses.push(resp);
      });
      // Fixed window rather than resolve-on-first: a broadcast has an unknown
      // number of responders, so we collect until the window closes.
      const timeout = setTimeout(() => {
        cancellation.abort();
        collectingCallbacks.delete(command.requestId);
        resolve(responses);
      }, windowMs);

      publishSafely(command, { deadline: Date.now() + windowMs, signal: cancellation.signal }, () => {
        clearTimeout(timeout); cancellation.abort(); collectingCallbacks.delete(command.requestId); resolve(responses);
      });
    });
  };

  const bridgeExec = (
    command: string,
    workingDir: string,
    bridgeId: string
  ): Promise<BridgeExecResponse> => {
    return new Promise((resolve, reject) => {
      const cancellation = new AbortController(); const deadline = Date.now() + timeoutMs;
      const requestId = uuidv4();
      const delivery: CommandDelivery = {};
      const timeout = setTimeout(() => {
        cancellation.abort();
        pendingCallbacks.delete(requestId);
        reject(commandTimeoutError("bridge_exec", delivery));
      }, timeoutMs);

      pendingCallbacks.set(requestId, (resp) => {
        clearTimeout(timeout);
        cancellation.abort();
        if (resp.success) {
          resolve(resp.data as BridgeExecResponse);
        } else {
          reject(new Error(resp.error ?? "bridge_exec failed"));
        }
      });

      const payload: BridgeExecPayload = { command, workingDir, bridgeId };
      publishSafely({ type: "bridge_exec", payload, requestId }, { deadline, signal: cancellation.signal, delivery }, error => {
        clearTimeout(timeout); cancellation.abort(); pendingCallbacks.delete(requestId); reject(error);
      });
    });
  };

  return { handleResponse, sendCommand, sendCommandCollect, bridgeExec };
}

export interface BridgeRpc {
  /** Fire-and-forget publish on the commands channel (no-op when not connected). */
  publishCommand: (command: Command) => void;
  /** Request/response RPC: first matching response wins; 30s timeout. */
  sendCommand: (command: Command, options?: SendOptions) => Promise<CommandResponse>;
  /** Broadcast RPC: collects every response within windowMs (default 1500ms). */
  sendCommandCollect: (command: Command, windowMs?: number) => Promise<CommandResponse[]>;
  /** Run a shell command on a specific bridge. */
  bridgeExec: (command: string, workingDir: string, bridgeId: string) => Promise<BridgeExecResponse>;
  /**
   * Observe EVERY command_response arriving on the channel (including replies
   * to fire-and-forget publishes). Returns an unregister function.
   */
  onResponse: (listener: (response: CommandResponse) => void) => () => void;
  /**
   * Run a listener on every (re)subscribe of the commands channel — and
   * immediately, if the channel is already subscribed when registering (e.g.
   * StrictMode remount reusing useCentrifugo's subscription, where the
   * 'subscribed' event won't re-fire). When individual bridges recover, the
   * listener receives their IDs. A channel-wide notification has no IDs.
   */
  onSubscribed: (listener: (readyBridgeIds?: readonly string[]) => void) => () => void;
  lastResponse: CommandResponse | null;
}

/**
 * Owns the shared `commands:rpc#{userId}` channel: requestId correlation,
 * the 30s timeout pattern, and broadcast-collect — the bridge-RPC transport
 * used by session management. Exactly one instance
 * should exist per Dashboard; other hooks receive the returned object instead
 * of opening a second subscription to the same channel (centrifuge-js throws
 * on a duplicate newSubscription(channel) call).
 */
export function useBridgeRpc(client: CentrifugoClientLike | null, userId: string | null): BridgeRpc {
  const [lastResponse, setLastResponse] = useState<CommandResponse | null>(null);
  const commandsSubRef = useRef<BridgeRpcSubscriptionLike | null>(null);
  const responseListenersRef = useRef<Set<(response: CommandResponse) => void>>(new Set());
  const subscribedListenersRef = useRef<Set<(readyBridgeIds?: readonly string[]) => void>>(new Set());
  const coreRef = useRef<RpcCore | null>(null);
  if (coreRef.current === null) {
    coreRef.current = createRpcCore((command, options) => {
      return commandsSubRef.current?.publish(command, options);
    }, client?.commandTimeoutMs);
  }
  const core = coreRef.current;

  useEffect(() => {
    if (!client || !userId) return;

    const commandsChannel = accountChannel("commands:rpc", userId);

    // commandsChannel is shared: useCentrifugo may already have created (and
    // attached an inbound-signal listener to) this Subscription before this
    // effect runs. Reuse it instead of tearing it down, so that listener
    // survives — Centrifuge only allows one Subscription object per channel.
    const commandsSub =
      client.getSubscription(commandsChannel) ?? client.newSubscription(commandsChannel);

    // Named handlers so cleanup can off() exactly these listeners: the shared
    // commands subscription must never see removeAllListeners()/unsubscribe(),
    // or useCentrifugo's inbound-signal listener would be silently stripped
    // (e.g. under StrictMode double-mount, where this cleanup runs while
    // useCentrifugo's listener must stay alive).
    const onCommandsPublication = (ctx: { data: unknown; info?: { user?: string } }) => {
      // Fail-closed: Centrifugo gates SUBSCRIBE but not PUBLISH on user-limited
      // channels, so a foreign authenticated user could publish a spoofed
      // command_response to resolve/pollute our pending RPCs. Accept only
      // publications from the channel owner (the bridge connects with sub ==
      // userId, so its responses carry info.user == userId). Missing/mismatched
      // publisher identity is dropped.
      if (ctx.info?.user !== userId) return;

      const data = ctx.data as CommandResponseMessage;

      if (data.type === "command_response" && data.response) {
        setLastResponse(data.response);
        core.handleResponse(data.response);
        for (const listener of responseListenersRef.current) listener(data.response);
      }
    };
    commandsSub.on("publication", onCommandsPublication);

    const onSubscribedEvent = (ctx: MessageEvents["subscribed"] = {}) => {
      for (const listener of subscribedListenersRef.current) listener(ctx.readyBridgeIds);
    };
    commandsSub.on("subscribed", onSubscribedEvent);

    commandsSubRef.current = commandsSub;
    commandsSub.subscribe();

    return () => {
      // Shared with useCentrifugo: detach ONLY this hook's listeners. The
      // subscription's lifecycle ends with the client (client.disconnect in
      // useCentrifugo's teardown) — never unsubscribe/remove it here.
      commandsSub.off("publication", onCommandsPublication);
      commandsSub.off("subscribed", onSubscribedEvent);
      commandsSubRef.current = null;
    };
  }, [client, userId, core]);

  const publishCommand = useCallback((command: Command) => {
    if (!commandsSubRef.current) return;
    void commandsSubRef.current.publish(command).catch(() => {
      const response: CommandResponse = { requestId: command.requestId, success: false, error: "Encrypted request could not be delivered", data: { code: "approval_required" } };
      core.handleResponse(response); setLastResponse(response);
      for (const listener of responseListenersRef.current) listener(response);
    });
  }, [core]);

  const sendCommand = useCallback(
    (command: Command, options?: SendOptions): Promise<CommandResponse> => {
      if (!commandsSubRef.current) return Promise.reject(Object.assign(new Error("Not connected"), { code: "unsent" }));
      return core.sendCommand(command, options);
    },
    [core]
  );

  const sendCommandCollect = useCallback(
    (command: Command, windowMs?: number): Promise<CommandResponse[]> => {
      if (!commandsSubRef.current) return Promise.reject(new Error("Not connected"));
      return core.sendCommandCollect(command, windowMs);
    },
    [core]
  );

  const bridgeExec = useCallback(
    (command: string, workingDir: string, bridgeId: string): Promise<BridgeExecResponse> => {
      if (!userId) return Promise.reject(new Error("Not connected"));
      return core.bridgeExec(command, workingDir, bridgeId);
    },
    [userId, core]
  );

  const onResponse = useCallback((listener: (response: CommandResponse) => void) => {
    responseListenersRef.current.add(listener);
    return () => {
      responseListenersRef.current.delete(listener);
    };
  }, []);

  const onSubscribed = useCallback((listener: (readyBridgeIds?: readonly string[]) => void) => {
    subscribedListenersRef.current.add(listener);
    // The shared subscription may already be live when a consumer registers
    // (its 'subscribed' event won't re-fire), so invoke immediately.
    if (commandsSubRef.current?.state === SUBSCRIBED_STATE) listener(commandsSubRef.current.readyBridgeIds?.());
    return () => {
      subscribedListenersRef.current.delete(listener);
    };
  }, []);

  return useMemo(
    () => ({
      publishCommand,
      sendCommand,
      sendCommandCollect,
      bridgeExec,
      onResponse,
      onSubscribed,
      lastResponse,
    }),
    [publishCommand, sendCommand, sendCommandCollect, bridgeExec, onResponse, onSubscribed, lastResponse]
  );
}
