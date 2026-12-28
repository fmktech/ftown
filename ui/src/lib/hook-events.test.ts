import { describe, expect, it } from "vitest";

import { clearsManualInputNotice, extractManualInputNotice, hookEventToActivity, extractToolLabel, isWithParentNotice, type ManualInputNotice } from "./hook-events";

describe("isWithParentNotice", () => {
  it("greys only parent-routed items the parent has not escalated", () => {
    expect(isWithParentNotice({ route: "parent", escalatedAt: undefined })).toBe(true);
    expect(isWithParentNotice({})).toBe(false);
    expect(isWithParentNotice({ route: "human" })).toBe(false);
    expect(isWithParentNotice({ route: "parent", escalatedAt: "2026-11-13T00:00:00.000Z" })).toBe(false);
  });
});

describe("extractManualInputNotice", () => {
  it("uses committed ledger identity and creation time rather than a harness notification id", () => {
    const notice = extractManualInputNotice("Notification", { notification_type: "agent_needs_input", notification_id: "harness-id",
      attentionId: "ledger-id", attentionSequence: 2, attentionCreatedAt: "2026-10-24T10:00:00Z", message: "Review" }, 999);
    expect(notice).toMatchObject({ attentionId: "ledger-id", attentionSequence: 2, receivedAt: Date.parse("2026-10-24T10:00:00Z") });
    expect(extractManualInputNotice("Notification", { notification_type: "agent_needs_input", notification_id: "harness-id" }, 999)).not.toHaveProperty("attentionId");
  });
  it.each(["permission_prompt", "elicitation_dialog", "agent_needs_input"])(
    "recognizes %s as requiring human input",
    (notificationType) => {
      expect(extractManualInputNotice("Notification", {
        notification_type: notificationType,
        title: "Input needed",
        message: "Choose an option",
      }, 123)).toEqual({
        type: notificationType,
        title: "Input needed",
        message: "Choose an option",
        receivedAt: 123,
      });
    },
  );

  it("ignores notifications that do not block on a user response", () => {
    expect(extractManualInputNotice("Notification", {
      notification_type: "auth_success",
      message: "Signed in",
    })).toBeNull();
    expect(extractManualInputNotice("Stop", {
      notification_type: "permission_prompt",
    })).toBeNull();
  });

  it("provides readable fallback copy", () => {
    expect(extractManualInputNotice("Notification", {
      notification_type: "agent_needs_input",
    }, 456)).toMatchObject({
      title: "Session needs your input",
      message: "Open the session to respond.",
      receivedAt: 456,
    });
  });

  it("recognizes an AskUserQuestion tool call and exposes its first question", () => {
    expect(extractManualInputNotice("PreToolUse", {
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Which deployment should I use?" }] },
    }, 789)).toEqual({
      type: "ask_user",
      title: "Session is asking a question",
      message: "Which deployment should I use?",
      receivedAt: 789,
    });
  });

  it.each([
    {
      harness: "Codex",
      eventName: "PreToolUse",
      data: {
        tool_name: "request_user_input",
        tool_input: { questions: [{ question: "Which branch should I use?" }] },
      },
      question: "Which branch should I use?",
    },
    {
      harness: "Cursor",
      eventName: "preToolUse",
      data: {
        toolName: "AskQuestion",
        toolInput: { prompt: "Approve this migration?" },
      },
      question: "Approve this migration?",
    },
    {
      harness: "Pi",
      eventName: "PreToolUse",
      data: {
        tool_name: "ftown_ask_user",
        tool_input: { question: "Which environment should I deploy?" },
      },
      question: "Which environment should I deploy?",
    },
  ])("recognizes $harness ask tools and their native input shapes", ({ eventName, data, question }) => {
    expect(extractManualInputNotice(eventName, data, 900)).toMatchObject({
      type: "ask_user",
      message: question,
      receivedAt: 900,
    });
  });

  it("does not treat ordinary tools as manual input", () => {
    expect(extractManualInputNotice("PreToolUse", {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    })).toBeNull();
  });
});

describe("clearsManualInputNotice", () => {
  it("clears after a submitted prompt, completed tool, or elicitation resolution", () => {
    expect(clearsManualInputNotice("UserPromptSubmit", {})).toBe(true);
    expect(clearsManualInputNotice("PostToolUse", { tool_name: "AskUserQuestion" })).toBe(true);
    expect(clearsManualInputNotice("PostToolUse", { tool_name: "Bash" })).toBe(true);
    expect(clearsManualInputNotice("postToolUseFailure", { toolName: "Bash" })).toBe(true);
    expect(clearsManualInputNotice("Notification", { notification_type: "elicitation_complete" })).toBe(true);
  });
});

describe("current attention lifecycle", () => {
  const notice = (type: ManualInputNotice["type"]): ManualInputNotice => ({ type, title: "Input", message: "Review this", receivedAt: 1 });

  it.each(["PostToolUse", "postToolUse", "postToolUseFailure"])("keeps explicit agent attention after %s", (event) => {
    expect(clearsManualInputNotice(event, { tool_name: "Bash" }, notice("agent_needs_input"))).toBe(false);
  });

  it.each(["elicitation_complete", "elicitation_response"])("keeps explicit agent attention after unrelated %s", (notification_type) => {
    expect(clearsManualInputNotice("Notification", { notification_type }, notice("agent_needs_input"))).toBe(false);
  });

  it("leaves it to the bridge whether a finished tool settles a permission question", () => {
    for (const event of ["PostToolUse", "postToolUse", "postToolUseFailure"]) {
      expect(clearsManualInputNotice(event, { tool_name: "Bash", questionsSettled: false }, notice("permission_prompt"))).toBe(false);
      expect(clearsManualInputNotice(event, { tool_name: "Bash", questionsSettled: true }, notice("permission_prompt"))).toBe(true);
      expect(clearsManualInputNotice(event, { tool_name: "Bash" }, notice("ask_user"))).toBe(true);
    }
    expect(clearsManualInputNotice("UserPromptSubmit", { injected: true }, notice("permission_prompt"))).toBe(false);
  });

  it("closes a permission question with a turn that leaves nothing which can ask", () => {
    const over = { background_tasks: [] };
    expect(clearsManualInputNotice("Stop", over, notice("permission_prompt"))).toBe(true);
    expect(clearsManualInputNotice("Stop", { background_tasks: [{ id: "a", type: "subagent" }] }, notice("permission_prompt"))).toBe(false);
    expect(clearsManualInputNotice("Stop", { background_tasks: [{ id: "b", type: "shell" }] }, notice("permission_prompt"))).toBe(true);
    expect(clearsManualInputNotice("Stop", { background_tasks: [{ id: "b", type: "shell" }, { id: "a", type: "subagent" }] }, notice("permission_prompt"))).toBe(false);
    const network = { ...notice("permission_prompt"), message: "A sandboxed command needs network access" };
    expect(clearsManualInputNotice("Stop", { background_tasks: [{ id: "b", type: "shell" }] }, network)).toBe(false);
    expect(clearsManualInputNotice("Stop", over, network)).toBe(true);
    expect(clearsManualInputNotice("Stop", {}, notice("permission_prompt"))).toBe(false);
    expect(clearsManualInputNotice("Stop", { ...over, questionsSettled: false }, notice("permission_prompt"))).toBe(false);
    for (const type of ["elicitation_dialog", "agent_needs_input", "ask_user"] as const) expect(clearsManualInputNotice("Stop", over, notice(type))).toBe(false);
  });

  it.each(["UserPromptSubmit", "beforeSubmitPrompt"])("lets %s clear non-explicit types but preserves explicit", (event) => {
    expect(clearsManualInputNotice(event, {}, notice("permission_prompt"))).toBe(true);
    expect(clearsManualInputNotice(event, {}, notice("elicitation_dialog"))).toBe(true);
    expect(clearsManualInputNotice(event, {}, notice("ask_user"))).toBe(true);
    expect(clearsManualInputNotice(event, {}, notice("agent_needs_input"))).toBe(false);
  });

  it.each(["UserPromptSubmit", "beforeSubmitPrompt"])("an injected %s clears no notice type", (event) => {
    for (const type of ["agent_needs_input", "permission_prompt", "elicitation_dialog", "ask_user"] as const) {
      expect(clearsManualInputNotice(event, { injected: true }, notice(type))).toBe(false);
    }
    const durable: ManualInputNotice = { type: "agent_needs_input", title: "t", message: "m", receivedAt: 1, attentionId: "a1", attentionSequence: 1 };
    expect(clearsManualInputNotice(event, { injected: true }, durable)).toBe(false);
    const durableQuestion: ManualInputNotice = { type: "ask_user", title: "t", message: "m", receivedAt: 1, attentionId: "a1", attentionSequence: 1,
      prompt: { channel: "hook", questions: [{ question: "Q", options: [{ label: "A" }], multiSelect: false, allowText: false }] } };
    expect(clearsManualInputNotice(event, { injected: true }, durableQuestion)).toBe(false);
    // C1: a human prompt clears no explicit notice, durable or not.
    expect(clearsManualInputNotice(event, {}, durable)).toBe(false);
    expect(clearsManualInputNotice(event, {}, durableQuestion)).toBe(false);
  });

  it.each(["permission_prompt", "elicitation_dialog", "ask_user"] as const)("preserves the legacy %s tool-completion lifecycle", (type) => {
    for (const event of ["PostToolUse", "postToolUse", "postToolUseFailure"]) {
      expect(clearsManualInputNotice(event, {}, notice(type))).toBe(true);
    }
    expect(clearsManualInputNotice("Notification", { notification_type: "elicitation_complete" }, notice(type))).toBe(true);
  });
});

describe("hookEventToActivity", () => {
  it("keeps the existing activity mapping intact", () => {
    expect(hookEventToActivity("UserPromptSubmit")).toBe("thinking");
    expect(hookEventToActivity("PreToolUse")).toBe("tool_use");
    expect(hookEventToActivity("Stop")).toBe("idle");
  });

  it("maps FtownProgress heartbeats and labels them with the harness status", () => {
    expect(hookEventToActivity("FtownProgress", { progress: { kind: "subagents", running: 2 } })).toBe("tool_use");
    expect(hookEventToActivity("FtownProgress", { progress: { kind: "subagents", running: 0 } })).toBeNull();
    expect(hookEventToActivity("FtownProgress", { progress: { kind: "jobs", running: 0 } })).toBe("idle");
    expect(hookEventToActivity("FtownProgress")).toBeNull();
    expect(extractToolLabel("FtownProgress", { tool_name: "task", status_text: "waiting on 2 subagents (1 done)" }))
      .toBe("waiting on 2 subagents (1 done)");
    expect(extractToolLabel("PreToolUse", { tool_name: "task", status_text: "ignored" })).toBe("task");
  });
});

describe("structured prompts", () => {
  const question = { question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] };
  const mailPrompt = { channel: "mail", questions: [{ question: "Which?", options: [{ label: "A" }], multiSelect: false, allowText: false }] };

  it("takes a valid mail attentionPrompt from an explicit request", () => {
    const notice = extractManualInputNotice("Notification", { notification_type: "agent_needs_input", message: "m", attentionPrompt: mailPrompt }, 1);
    expect(notice?.prompt).toMatchObject({ channel: "mail", questions: [{ question: "Which?" }] });
  });

  it("ignores an invalid or non-request attentionPrompt", () => {
    const base = { notification_type: "agent_needs_input", message: "m" };
    expect(extractManualInputNotice("Notification", { ...base, attentionPrompt: { channel: "mail", questions: [] } }, 1)).not.toHaveProperty("prompt");
    expect(extractManualInputNotice("Notification", { ...base, attentionPrompt: "x" }, 1)).not.toHaveProperty("prompt");
    expect(extractManualInputNotice("Notification", { notification_type: "permission_prompt", attentionPrompt: mailPrompt }, 1)).not.toHaveProperty("prompt");
  });

  it("derives a hook prompt and stamp from AskUserQuestion", () => {
    const notice = extractManualInputNotice("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [question] },
      attentionId: "a1", attentionSequence: 3, attentionCreatedAt: "2026-10-24T10:00:00Z" }, 9);
    expect(notice).toMatchObject({ type: "ask_user", message: "Which?", attentionId: "a1", attentionSequence: 3,
      receivedAt: Date.parse("2026-10-24T10:00:00Z"), prompt: { channel: "hook" } });
  });

  it("keeps the legacy notice when the question has no parseable prompt or no stamp", () => {
    const legacy = extractManualInputNotice("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { question: "Hi?" } }, 9);
    expect(legacy).toEqual({ type: "ask_user", title: "Session is asking a question", message: "Hi?", receivedAt: 9 });
    const unstamped = extractManualInputNotice("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [question] } }, 9);
    expect(unstamped).toMatchObject({ prompt: { channel: "hook" }, receivedAt: 9 });
    expect(unstamped).not.toHaveProperty("attentionId");
  });

  it("never clears a stamped question locally; the bridge resolves it", () => {
    const notice: ManualInputNotice = { type: "ask_user", title: "t", message: "m", receivedAt: 1, attentionId: "a1", attentionSequence: 1,
      prompt: { channel: "hook", questions: [{ question: "Q", options: [{ label: "A" }], multiSelect: false, allowText: false }] } };
    expect(clearsManualInputNotice("PostToolUse", { tool_name: "Bash" }, notice)).toBe(false);
    expect(clearsManualInputNotice("PostToolUse", { tool_name: "AskUserQuestion" }, notice)).toBe(false);
    expect(clearsManualInputNotice("UserPromptSubmit", {}, notice)).toBe(false);
    expect(clearsManualInputNotice("PostToolUse", { tool_name: "Bash" }, { ...notice, prompt: undefined })).toBe(true);
  });

  it("accepts a mail attentionPrompt with unknown extra keys and rejects a hook-channel one", () => {
    const extra = { channel: "mail", future: 1, questions: [{ question: "Q", future: true, options: [{ label: "A", future: 1 }], multiSelect: false, allowText: false }] };
    const base = { notification_type: "agent_needs_input", message: "m" };
    expect(extractManualInputNotice("Notification", { ...base, attentionPrompt: extra }, 1)?.prompt?.questions[0].options).toEqual([{ label: "A" }]);
    expect(extractManualInputNotice("Notification", { ...base, attentionPrompt: { ...extra, channel: "hook" } }, 1)).not.toHaveProperty("prompt");
  });
});

describe("routing fields passthrough", () => {
  const base = { notification_type: "agent_needs_input" as const, message: "m" };
  it("passes valid routing fields through on both notice kinds", () => {
    const routed = { ...base, route: "parent", routedTo: "boss", escalatedAt: "2026-11-13T00:00:00.000Z", escalationNote: "n", answeredBy: { kind: "session", sessionId: "boss", name: "Boss" } };
    expect(extractManualInputNotice("Notification", routed, 1)).toMatchObject({
      route: "parent", routedTo: "boss", escalatedAt: "2026-11-13T00:00:00.000Z", escalationNote: "n",
      answeredBy: { kind: "session", sessionId: "boss", name: "Boss" },
    });
    expect(extractManualInputNotice("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { question: "Q?" }, ...routed }, 1))
      .toMatchObject({ route: "parent", answeredBy: { kind: "session" } });
    expect(extractManualInputNotice("Notification", { ...base, route: "human" }, 1)).toMatchObject({ route: "human" });
  });
  it("drops invalid routing values but keeps the valid ones beside them", () => {
    const notice = extractManualInputNotice("Notification", {
      ...base, route: "up", routedTo: "   ", escalatedAt: "not-a-date", escalationNote: "  ",
      answeredBy: { kind: "robot", sessionId: 7 },
    }, 1);
    expect(notice).not.toHaveProperty("route");
    expect(notice).not.toHaveProperty("routedTo");
    expect(notice).not.toHaveProperty("escalatedAt");
    expect(notice).not.toHaveProperty("escalationNote");
    expect(notice).not.toHaveProperty("answeredBy");
    const mixed = extractManualInputNotice("Notification", {
      ...base, route: "up", routedTo: "boss", answeredBy: { kind: "robot" },
    }, 1);
    expect(mixed).not.toHaveProperty("route");
    expect(mixed).not.toHaveProperty("answeredBy");
    expect(mixed).toHaveProperty("routedTo", "boss");
  });
  it("emits no routing keys when the event carries none", () => {
    expect(extractManualInputNotice("Notification", base, 1)).toEqual({ type: "agent_needs_input", title: "Session needs your input", message: "m", receivedAt: 1 });
  });
});
