import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@/app/globals.css";
import { AttentionDraftsProvider } from "../../AttentionDrafts";
import type { InboxEntry } from "../../SessionInbox";
import { demoGlance, demoInput, largeDemo, smallDemo } from "../demo";
import { MapPage } from "../MapPage";
import { buildMapModel } from "../model";
import type { SurfaceHandle } from "../Surface";
import type { MapActions } from "../types";

/* The map with invented agents, to look at. Built by scripts/map-preview.mjs, never part of the page. */
const wanted = new URLSearchParams(location.hash.slice(1));

/** #trouble: a question whose computer is away, one with three parts, and answers that fail. */
function troubled(entry: InboxEntry): InboxEntry {
  if (entry.notice.route === "parent") return { ...entry, replyDisabledReason: "Moss is offline. You can answer when it is back." };
  const { prompt } = entry.notice;
  return prompt ? { ...entry, notice: { ...entry.notice, message: "Three questions about the receipts.", prompt: { ...prompt, questions: [...prompt.questions, { question: "Which languages come first?", options: ["German", "Dutch", "Danish"].map(label => ({ label })), multiSelect: true, allowText: false }, { question: "What is printed at the end of each receipt?", options: [], multiSelect: false, allowText: true }] } } } : entry;
}

function Preview() {
  const [look, setLook] = useState<"light" | "dark">(wanted.get("look") === "dark" ? "dark" : "light"), [many, setMany] = useState(wanted.has("many")), [unfolded, setUnfolded] = useState<Set<string>>(() => new Set(wanted.get("open")?.split(",") ?? [])), [said, setSaid] = useState(""), [boards, setBoards] = useState(!wanted.has("quiet")), [talks, setTalks] = useState(!wanted.has("quiet"));
  useEffect(() => { document.documentElement.dataset.look = look; }, [look]);
  const [back, setBack] = useState(false), surface = useRef<SurfaceHandle>(null), demo = useMemo(() => many ? largeDemo() : smallDemo(), [many]);
  const [closed, setClosed] = useState<string[]>([]), input = useMemo(() => { const all = demoInput(demo, [...unfolded]); const inbox = all.inbox.filter(entry => !closed.includes(entry.session.id)); return { ...all, glance: demoGlance({ boards, talks }), inbox: wanted.has("trouble") ? inbox.map(troubled) : inbox }; }, [demo, unfolded, closed, boards, talks]);
  const model = useMemo(() => {
    if (!wanted.has("news")) return buildMapModel(input);
    // #news: Kiosk is hidden, an account, quiet agents, and computers whose line is not sure.
    const { projects, sessions, computerOf } = input, away = (name: string) => name === "Kiosk" && !back;
    return buildMapModel({ ...input, projects: projects.filter(({ name }) => !away(name)), hidden: projects.filter(({ name }) => away(name)), lastActive: new Map(sessions.map(({ id }) => [id, "15 min ago"])),
      activity: new Map(input.activity).set("t3", { activity: "idle" }), sessions: sessions.map(session => ["t2", "l0", "t3"].includes(session.id) ? { ...session, account: "studio" } : session),
      computerOf: session => ({ ...computerOf(session), ...(session.id === "t2" && { line: "checking" as const }), ...(session.id === "l0" && { line: "reconnecting" as const }) }) });
  }, [input, back]);
  const say = (text: string) => { setSaid(text); };
  const actions = useMemo<MapActions>(() => ({
    openAgent: id => say(`Opens the terminal of ${id}`), openPreview: () => say("Opens the page"), openReview: () => say("Opens the pull request"), openAgentMenu: session => say(`Menu of ${session.name}`),
    toggleWorkers: id => setUnfolded(now => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next; }),
    dismissNotes: notes => say(`Dismissed ${notes.length}`), newAgent: () => say("New agent"), openBoard: name => say(`Board of ${name}`), openTicket: (name, id) => say(`Ticket ${id} of ${name}`), openTalk: (name, thread) => say(thread ? `Thread ${thread.threadId} of ${name}` : `Discussion of ${name}`), openProjectMenu: name => say(`Menu of ${name}`), showProjects: () => setBack(true), openComputers: () => say("Computers"), openInbox: () => say("Inbox"),
  }), []);
  const other = (name: string) => () => say(name);
  return <div className="flex" style={{ position: "fixed", inset: 0 }}>
    <MapPage key={String(many)} model={model} actions={actions} phone={innerWidth < 768} surface={surface} inboxOpen={false} inbox={null} onSearch={() => say("Search")} notes={{ entries: input.inbox, onReply: async () => {},
        onDismiss: async entry => { if (wanted.has("trouble")) throw new Error("Not connected to the computer. Try again."); setClosed(now => [...now, entry.session.id]); }, onAnswer: async entry => { if (wanted.has("trouble")) return { ok: false, message: "The computer that runs this session is not ready to answer. Try again in a moment." }; setClosed(now => [...now, entry.session.id]); return { ok: true, message: `Answer delivered to ${entry.session.name}.` }; } }}
      onAllWorkers={shown => setUnfolded(new Set(shown ? demo.sessions.flatMap(session => session.parentSessionId ?? []) : []))}
      menu={{ boards, talks, computers: 4, offline: 1, updates: 1, hiddenProjects: ["Orchard"], leaveLabel: "Return to computers", settings: null, actions: { openComputers: other("Computers"), openSkills: other("Skills"), openSecurity: other("Security"), newProject: other("New project"), connectComputer: other("Connect a computer"), showProject: other("Shows the project"), toggleBoards: () => setBoards(now => !now), toggleTalks: () => setTalks(now => !now), openList: other("Classic view"), leave: other("Return to computers") } }} />
    {!wanted.has("plain") && <div style={{ position: "fixed", left: 12, bottom: 12, zIndex: 50, display: "flex", gap: 6, alignItems: "center", background: "#1c1b2b", color: "#fff", borderRadius: 10, padding: 6, font: "14px system-ui", maxWidth: "calc(100vw - 180px)", flexWrap: "wrap" }}>
      <button type="button" style={{ minHeight: 44, padding: "0 10px" }} onClick={() => setLook(look === "dark" ? "light" : "dark")}>{look === "dark" ? "Light" : "Dark"}</button>
      <button type="button" style={{ minHeight: 44, padding: "0 10px" }} onClick={() => { setMany(!many); setUnfolded(new Set()); }}>{many ? "Normal day" : "60 agents"}</button>
      <span role="status">{said}</span>
    </div>}
  </div>;
}
createRoot(document.getElementById("map")!).render(<AttentionDraftsProvider><Preview /></AttentionDraftsProvider>);
