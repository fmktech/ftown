"use client";

import { useState, useEffect, useRef } from "react";
import type { MessageClient, MessageSubscription } from "@/lib/message-client";
import { sessionChannel } from "@security/ledger/channels";
import { hookEventToActivity } from "@/lib/hook-events";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

interface HookEventMessage {
  type: "hook_event";
  eventName: string;
  data: Record<string, unknown>;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

interface UseSessionEventsResult {
  usage: TokenUsage;
  activity: "thinking" | "tool_use" | "idle";
}

export function useSessionEvents(
  client: MessageClient | null,
  sessionId: string | null,
  userId: string | null
): UseSessionEventsResult {
  const [usage, setUsage] = useState<TokenUsage>({ inputTokens: 0, outputTokens: 0 });
  const [activity, setActivity] = useState<"thinking" | "tool_use" | "idle">("idle");
  const subRef = useRef<MessageSubscription | null>(null);

  useEffect(() => {
    if (!client || !sessionId || !userId) {
      setUsage({ inputTokens: 0, outputTokens: 0 });
      setActivity("idle");
      return;
    }

    let channel: string;
    // A session id that cannot name a channel is never subscribed.
    try { channel = sessionChannel("events", sessionId, userId); } catch { return; }

    const existing = client.getSubscription(channel);
    if (existing) {
      existing.removeAllListeners();
      existing.unsubscribe();
      client.removeSubscription(existing);
    }

    const sub = client.newSubscription(channel, {
      since: { offset: 0, epoch: "" },
    });

    sub.on("publication", (ctx) => {
      const msg = ctx.data as HookEventMessage;
      if (msg.type !== "hook_event") return;

      if (msg.usage) {
        setUsage({
          inputTokens: msg.usage.inputTokens,
          outputTokens: msg.usage.outputTokens,
        });
      }

      const next = hookEventToActivity(msg.eventName, msg.data);
      if (next) {
        setActivity(next);
      }
    });

    sub.subscribe();
    subRef.current = sub;

    return () => {
      sub.removeAllListeners();
      sub.unsubscribe();
      client.removeSubscription(sub);
      subRef.current = null;
      setUsage({ inputTokens: 0, outputTokens: 0 });
      setActivity("idle");
    };
  }, [client, sessionId, userId]);

  return { usage, activity };
}
