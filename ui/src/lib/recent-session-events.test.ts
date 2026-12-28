import { expect, it } from "vitest";
import { RecentSessionEvents } from "../../../bridge/src/recent-session-events";
import { clearsManualInputNotice, extractManualInputNotice, extractToolLabel, hookEventToActivity, type ManualInputNotice } from "./hook-events";

type Event = { eventName: string; data: Record<string, unknown> };
/** What the dashboard shows after these events, by its own rules. Notices of the attention store come from there. */
function shown(events: Event[]) {
  let activity: string | null = null, tool: string | undefined, notice: ManualInputNotice | undefined;
  for (const { eventName, data } of events) {
    const next = hookEventToActivity(eventName, data), asks = extractManualInputNotice(eventName, data, 0);
    const clears = clearsManualInputNotice(eventName, data, notice);
    if (next) { activity = next; tool = next === "tool_use" ? extractToolLabel(eventName, data) : undefined; }
    if (asks) notice = asks;
    if (clears) notice = undefined;
  }
  return { activity, tool, notice: notice?.attentionId ? undefined : notice };
}
const names = ["UserPromptSubmit", "beforeSubmitPrompt", "sessionStart", "PreToolUse", "preToolUse", "beforeShellExecution", "beforeMCPExecution", "PostToolUse",
  "postToolUse", "afterShellExecution", "afterFileEdit", "afterMCPExecution", "Stop", "stop", "SessionEnd", "sessionEnd", "postToolUseFailure", "FtownProgress",
  "Notification", "SubagentStop", "PreCompact", "AttentionSnapshot"];
const variants: Record<string, unknown>[] = [{}, { injected: true }, { questionsSettled: true }, { questionsSettled: false }, { background_tasks: [] }, { background_tasks: [1] }, { background_tasks: [{ id: "b", type: "shell" }] },
  { tool_name: "Bash" }, { toolName: "Shell" }, { command: "npm test ".repeat(12) }, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } },
  { progress: { kind: "subagents", running: 2 }, status_text: "two run" }, { progress: { kind: "subagents", running: 0 } }, { progress: { kind: "jobs", running: 0 } },
  ...["permission_prompt", "elicitation_dialog", "agent_needs_input", "elicitation_complete", "elicitation_response", "idle_prompt"].map(notification_type => ({ notification_type, message: "May I?" })), { notification_type: "permission_prompt", message: "A sandboxed command needs network access" },
  { notification_type: "agent_needs_input", attentionId: "x", attentionSequence: 2 }];

it("shows a session after the kept events as after all of them", () => {
  let seed = 20_261_227;
  const random = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(seed / 65_536) % n; };
  let withNotice = 0;
  for (let run = 0; run < 20_000; run++) {
    const recent = new RecentSessionEvents(), all: Event[] = [];
    for (let i = 0, n = 1 + Math.min(11, Math.floor(run / 1500)); i < n; i++) {
      const event = { eventName: random(3) ? names[random(names.length)] : "Notification", data: { ...variants[random(variants.length)], ...(random(3) ? {} : variants[random(variants.length)]) } };
      all.push(event); recent.add({ channel: "events:s#o", cursor: i + 1, data: { type: "hook_event", ...event } });
    }
    const kept = recent.list(100_000).map(item => item.data as unknown as Event), expected = shown(all);
    if (expected.notice) withNotice++;
    expect(shown(kept), JSON.stringify(all)).toEqual(expected);
  }
  expect(withNotice).toBeGreaterThan(2000);
});

it.each([
  { message: "May I?", type: "shell", ends: true },
  { message: "A sandboxed command needs network access", type: "shell", ends: false },
  { message: "A sandboxed command needs network access", type: "monitor", ends: false },
])("shows after the kept events whether a turn that left a $type ended: $message", ({ message, type, ends }) => {
  for (const last of [[], [{ eventName: "Stop", data: { background_tasks: [] } }]]) {
    const recent = new RecentSessionEvents(), all: Event[] = [
      { eventName: "Notification", data: { notification_type: "permission_prompt", message } },
      { eventName: "Stop", data: { background_tasks: [{ id: "b", type, status: "running", command: "gh run watch" }] } }, ...last,
    ];
    all.forEach((event, i) => recent.add({ channel: "events:s#o", cursor: i + 1, data: { type: "hook_event", ...event } }));
    const kept = recent.list(100_000).map(item => item.data as unknown as Event);
    expect(shown(all).notice === undefined).toBe(ends || last.length > 0);
    expect(shown(kept)).toEqual(shown(all));
    expect(JSON.stringify(kept)).not.toContain("gh run watch");
  }
});
