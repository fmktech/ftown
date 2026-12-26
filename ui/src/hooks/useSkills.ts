"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Command, CommandResponse } from "@/types";
import { collectSkills } from "../../../bridge/src/skills-protocol";
import type { SkillComputer } from "../../../bridge/src/skills-matrix";

export interface SkillsComputer { id: string; name: string; /** Whether this browser can ask it now. */ ready: boolean; version?: string; /** False when it lets this browser look only. */ control?: boolean }
type Answer = Pick<SkillComputer, "status" | "inventory" | "error">;

/** Codes of a bridge that does not know the command. A paired browser may always read, so a refusal means an older bridge. */
const OLD_BRIDGE: ReadonlySet<unknown> = new Set(["permission_denied", "invalid_command", "unknown_command"]);
class Outdated extends Error {}

/** Asks each computer on its own: a slow or failed one never holds back the others. */
export function useSkills(computers: readonly SkillsComputer[], send: (command: Command) => Promise<CommandResponse>) {
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(new Map());
  const requests = useRef(new Map<string, symbol>());
  const sender = useRef(send);
  useEffect(() => { sender.current = send; }, [send]);

  /** `quiet`: nobody asked for it, so nothing on screen says that it runs, and a failure leaves what is there. */
  const visible = useRef(new Map<string, Promise<void>>());
  const load = useCallback((bridgeId: string, quiet = false): Promise<void> => {
    // One that is on screen already brings the same, and must end what it shows.
    const running = quiet && visible.current.get(bridgeId);
    if (running) return running;
    const request = Symbol(bridgeId);
    requests.current.set(bridgeId, request);
    const settle = (answer: Answer) => {
      if (requests.current.get(bridgeId) === request) setAnswers(current => new Map(current).set(bridgeId, answer));
    };
    // A refresh keeps the previous list on screen until the new one is there.
    if (!quiet) setAnswers(current => new Map(current).set(bridgeId, { status: "loading", inventory: current.get(bridgeId)?.inventory }));
    const loaded = collectSkills(async cursor => {
      const answer = await sender.current({ type: "list_skills", requestId: crypto.randomUUID(), payload: { bridgeId, ...(cursor && { cursor }) } } as Command);
      if (!answer.success) {
        if (OLD_BRIDGE.has((answer.data as { code?: unknown } | null | undefined)?.code)) throw new Outdated();
        throw new Error(answer.error || "Could not list skills.");
      }
      return answer.data;
    }, bridgeId).then(inventory => settle({ status: "ready", inventory }), (error: unknown) => {
      if (quiet) return;
      const message = error instanceof Error ? error.message : String(error);
      settle(error instanceof Outdated ? { status: "outdated" } : { status: "error", error: message });
    }).finally(() => { if (visible.current.get(bridgeId) === loaded) visible.current.delete(bridgeId); });
    if (!quiet) visible.current.set(bridgeId, loaded);
    return loaded;
  }, []);

  const ready = computers.filter(computer => computer.ready).map(computer => computer.id).sort().join("\n");
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const ids = ready ? ready.split("\n") : [];
    // Asked again when it comes back.
    for (const id of asked.current) if (!ids.includes(id)) asked.current.delete(id);
    for (const id of ids) if (!asked.current.has(id)) { asked.current.add(id); void load(id); }
  }, [ready, load]);
  useEffect(() => () => { requests.current.clear(); asked.current.clear(); visible.current.clear(); }, []);

  return {
    computers: computers.map(({ id, name, ready: online }): SkillComputer => {
      const answer = answers.get(id);
      // A list received before the connection was lost is still the last thing known, but not a current answer.
      return { id, name, ...(online ? answer ?? { status: "loading" } : { status: "offline", ...(answer?.inventory && { last: answer.inventory }) }) };
    }),
    refresh: (quiet = false) => Promise.all(computers.filter(computer => computer.ready).map(({ id }) => load(id, quiet))),
    retry: (id: string) => { void load(id); },
  };
}
