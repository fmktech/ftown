import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session, SessionCard } from "@/types";
import type { InboxEntry } from "../SessionInbox";
import type { ProjectDigest } from "../../../../bridge/src/project-digest-protocol";
import { keepColors } from "./model";
import type { MapComputer, MapGlance, MapInput } from "./types";

/* Invented agents for tests and pictures. Never real names. Not part of the page: nothing but tests and the preview may import it. */
const NOW = Date.parse("2026-12-28T13:20:00Z");
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const COMPUTERS: Record<string, MapComputer> = {
  birch: { id: "birch", name: "Birch", path: "local" }, wren: { id: "wren", name: "Wren", path: "direct" },
  heron: { id: "heron", name: "Heron", path: "relay" }, moss: { id: "moss", name: "Moss", path: "offline", lastSeen: NOW - 47 * 60_000 },
};
interface Demo { sessions: Session[]; activity: Map<string, SessionActivity>; inbox: InboxEntry[]; names: string[] }

function builder() {
  const demo: Demo = { sessions: [], activity: new Map(), inbox: [], names: [] };
  const agent = (id: string, projectName: string, name: string, options: { parent?: string; computer?: string; card?: Partial<SessionCard> & Pick<SessionCard, "state" | "headline">; doing?: SessionActivity["activity"]; more?: Partial<Session> } = {}) => {
    if (!demo.names.includes(projectName)) demo.names.push(projectName);
    const { parent, computer = "birch", card, doing, more } = options;
    const session: Session = { id, name, projectName, status: "running", bridgeId: computer, createdAt: at(300), updatedAt: at(3), shellType: "claude", model: "opus",
      ...(parent && { parentSessionId: parent }), ...(card && { card: { updatedAt: at(4), ...card } }), ...more };
    demo.sessions.push(session);
    if (doing) demo.activity.set(id, { activity: doing });
    return session;
  };
  const notice = (id: string, notice: InboxEntry["notice"]) => {
    const session = demo.sessions.find(item => item.id === id)!;
    demo.activity.set(id, { ...demo.activity.get(id), activity: "idle", attention: notice });
    const parentName = notice.route === "parent" && demo.sessions.find(item => item.id === session.parentSessionId)?.name;
    demo.inbox.push({ session, notice, bridgeName: COMPUTERS[session.bridgeId].name, ...(parentName && { parentName }) });
  };
  const ask = (id: string, question: string, options: string[], withParent = false) => notice(id, { type: "ask_user", title: "Question", message: question, attentionId: `ask-${id}`, receivedAt: NOW - 9 * 60_000,
    ...(withParent && { route: "parent" as const }), prompt: { channel: "mail", questions: [{ question, options: options.map(label => ({ label })), multiSelect: false, allowText: true }] } });
  const finished = (id: string, message: string) => notice(id, { type: "agent_needs_input", title: "Work complete", message, attentionId: `done-${id}`, receivedAt: NOW - 20 * 60_000 });
  return { demo, agent, ask, finished };
}

/** An ordinary day: three projects, two managers, two questions, one agent out of quota, one computer away. */
export function smallDemo(): Demo {
  const { demo, agent, ask, finished } = builder();
  agent("l0", "Lantern", "Lantern lead", { card: { state: "working", headline: "Release 2.4: two parts merged, two in work", progress: { done: 2, total: 4 } }, doing: "thinking" });
  agent("l1", "Lantern", "Photo import", { parent: "l0", computer: "wren", card: { state: "working", headline: "Reading old albums", progress: { done: 3, total: 5 } }, doing: "tool_use", more: { pullRequestUrl: "https://github.com/example/lantern/pull/212" } });
  agent("l2", "Lantern", "Offline maps", { parent: "l0", card: { state: "working", headline: "Tiles are saved, now the search" }, doing: "thinking" });
  agent("l3", "Lantern", "Icon set", { parent: "l0", computer: "heron", card: { state: "waiting_review", headline: "24 icons are ready to look at" } });
  agent("k0", "Kiosk", "Kiosk lead", { computer: "wren", card: { state: "working", headline: "Payment screens", progress: { done: 1, total: 3 } }, doing: "thinking" });
  agent("k1", "Kiosk", "Receipt printer", { parent: "k0", computer: "wren", card: { state: "working", headline: "Printer answers, paper size open" } });
  agent("k2", "Kiosk", "Card reader", { parent: "k0", computer: "heron", card: { state: "working", headline: "Test with the second reader" },
    more: { block: { reason: "usage_limit", resetAt: new Date(NOW + 60 * 60_000).toISOString(), screenTail: "", detectedAt: at(12), transitionKey: "k2-1" } } });
  agent("k3", "Kiosk", "Bigger buttons", { parent: "k0", card: { state: "done", headline: "Merged and live" }, more: { status: "completed" } });
  agent("t1", "Tidepool", "Tide tables", { computer: "moss", card: { state: "working", headline: "Checking the harbour of Emden" } });
  agent("t2", "Tidepool", "Website texts", { card: { state: "waiting_review", headline: "Three pages rewritten, please read them" }, more: { shellType: "codex", pullRequestUrl: "https://github.com/example/tidepool/pull/48", preview: { id: "t2-pages", files: [{ id: "p1", fileName: "index.html", kind: "html" }] } } });
  agent("t3", "Tidepool", "Shell", { more: { shellType: "shell", model: undefined } });
  ask("k1", "Which paper width should receipts use?", ["58 mm", "80 mm"]);
  ask("l2", "May I drop the old map format?", ["Yes", "Keep it for one release"], true);
  finished("k3", "Bigger buttons is merged and live.");
  return demo;
}

/** What the computers say about boards and discussions on that day: much in Lantern, an answer for the person in Tidepool, nothing new in Kiosk. */
export function demoGlance(more: Partial<MapGlance> = {}): MapGlance {
  const columns = (...counts: number[]) => ["Backlog", "In progress", "Blocked", "Review", "Done"].map((label, index) => ({ id: label.toLowerCase().replace(" ", "_"), label, count: counts[index] }));
  const digests: Array<[string, ProjectDigest]> = [
    ["Lantern", { board: { ticketCount: 14, changedAt: at(6), columns: columns(5, 3, 1, 1, 4), tickets: [
      { id: "t-1", title: "Albums without a date", column: "in_progress", changedAt: at(6), sessionIds: ["l1"] }, { id: "t-2", title: "Maps are gone after an update", column: "in_progress", changedAt: at(21), sessionIds: ["l2"] },
      { id: "t-3", title: "Icons for the settings page", column: "review", changedAt: at(48), sessionIds: ["l3"] }] },
      thread: { id: "th-1", channelId: "general", title: "Who changes the search index?", posts: [{ id: "p-1", text: "I wait until the albums are read.", author: { name: "Offline maps" }, createdAt: at(34) }, { id: "p-2", text: "Done in ten minutes, then it is yours. Please keep the old field for one release.", author: { name: "Photo import" }, createdAt: at(11) }] } }],
    ["Tidepool", { board: { ticketCount: 6, changedAt: at(9 * 60), columns: columns(3, 1, 0, 1, 1), tickets: [] },
      thread: { id: "th-2", channelId: "general", title: "Tone of the website", posts: [{ id: "p-3", text: "Short and friendly, no jokes.", author: { name: "User" }, createdAt: at(64) }, { id: "p-4", text: "All three pages follow that now. The page about spring tides is longer than the others, is that fine?", author: { name: "Website texts" }, createdAt: at(18) }] }, answered: { threadId: "th-2", postId: "p-4", createdAt: at(18) } }],
    ["Kiosk", { board: { ticketCount: 9, changedAt: at(26 * 60), columns: columns(4, 2, 0, 0, 3), tickets: [] }, thread: { id: "th-3", channelId: "general", title: "Paper sizes", posts: [{ id: "p-5", text: "Both printers can do 80 mm.", author: { name: "Receipt printer" }, createdAt: at(27 * 60) }] } }],
  ];
  return { digests: new Map(digests), boards: true, talks: true, now: NOW, read: new Set(), ...more };
}

/** 60 agents in 8 projects, for speed and for a full map. The same every time. */
export function largeDemo(): Demo {
  const { demo, agent, ask, finished } = builder();
  const projects = ["Lantern", "Kiosk", "Tidepool", "Harbour office ledger and yearly report", "Coast", "Orchard", "Meridian", "Quarry"], computers = Object.keys(COMPUTERS);
  const tasks = ["Search", "Import", "Billing", "Sign-in", "Export", "Charts", "Mail", "Backups", "Settings", "Uploads"];
  const lines = ["Tests are green, now the edge cases", "Reading the old code", "Second try after the review", "Moves the data in small steps", "Waits for the build"];
  for (let i = 0; i < 60; i++) {
    const project = projects[i % 8], round = Math.floor(i / 8), lead = `m${i % 8}`, computer = computers[(i * 3 + round) % (i % 7 === 0 ? 4 : 3)];
    if (!round) { agent(lead, project, project === "Orchard" ? "Release of the reading app" : `${project.split(" ")[0]} lead`, { computer: "birch", card: { state: "working", headline: `${project.split(" ")[0]}: the next release`, progress: { done: i % 4, total: 6 } }, doing: "thinking" }); continue; }
    const id = `a${i}`, card = { state: "working" as const, headline: lines[i % lines.length], progress: { done: i % 5, total: 5 } };
    agent(id, project, `${tasks[(i * 7) % tasks.length]} ${i}`, { ...(i % 9 !== 4 && { parent: lead }), computer: i === 37 ? "moss" : computer, card: (i % 11 === 0 || i === 45) ? { state: "waiting_review", headline: "Ready to look at" } : card, doing: (i % 11 === 0 || i === 45) ? undefined : i === 29 ? "idle" : i % 3 ? "tool_use" : "thinking" });
    if (i % 13 === 0 || i === 21) ask(id, `Should ${tasks[(i * 7) % tasks.length].toLowerCase()} keep the old behaviour for customers who never changed their settings?`, ["Yes", "No"]);
    else if (i % 17 === 0) finished(id, "Merged and live.");
  }
  return demo;
}

export function demoInput(demo: Demo, unfolded: readonly string[] = []): MapInput {
  const { colors } = keepColors(demo.names.map(name => ({ name })), {});
  const ids = new Set(demo.sessions.map(session => session.id));
  return { sessions: demo.sessions, activity: demo.activity, inbox: demo.inbox, unfolded: new Set(unfolded), seen: new Set(), hidden: [], lastActive: new Map(), computerOf: session => COMPUTERS[session.bridgeId],
    projects: demo.names.map(name => ({ name, boards: 1, color: colors.get(name)!, roots: demo.sessions.filter(session => session.projectName === name && !ids.has(session.parentSessionId ?? "")).map(session => session.id) })) };
}
