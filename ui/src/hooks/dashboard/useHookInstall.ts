import { useEffect, useRef } from "react";
import type { useBridgeRpc } from "@/hooks/useBridgeRpc";

/** Points the hooks of the agents on each computer at ftown, once for each computer and page. */
export function useHookInstall(readyBridges: readonly { bridgeId: string }[], bridgeExec: ReturnType<typeof useBridgeRpc>["bridgeExec"]) {
  const installedHookBridges = useRef(new Set<string>());

  useEffect(() => {
    for (const bridge of readyBridges) {
      if (installedHookBridges.current.has(bridge.bridgeId)) continue;
      installedHookBridges.current.add(bridge.bridgeId);

      const script = `
NOTIFY="$HOME/.ftown/notify.sh"
if [ ! -x "$NOTIFY" ]; then
  echo "ftown notify.sh missing (run ftown setup on this machine to install hooks)"
  exit 0
fi
python3 << 'PY'
import json, os

notify = os.path.expanduser("~/.ftown/notify.sh")

def is_ftown_notify(cmd):
    return isinstance(cmd, str) and cmd.endswith("notify.sh") and (
        ".ftown/" in cmd or "/ftown/bridge/hooks/" in cmd or cmd.endswith("/hooks/notify.sh")
    )

# Claude ~/.claude/settings.json
claude_path = os.path.expanduser("~/.claude/settings.json")
claude = {}
try:
    with open(claude_path) as f:
        claude = json.load(f)
except FileNotFoundError:
    pass
hooks = claude.setdefault("hooks", {})
entry = {"matcher": "", "hooks": [{"type": "command", "command": notify, "async": True}]}
for ev in ["UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse", "Notification"]:
    hooks[ev] = [entry]
os.makedirs(os.path.dirname(claude_path), exist_ok=True)
with open(claude_path, "w") as f:
    json.dump(claude, f, indent=2)

# Cursor ~/.cursor/hooks.json
cursor_path = os.path.expanduser("~/.cursor/hooks.json")
cursor = {"version": 1, "hooks": {}}
try:
    with open(cursor_path) as f:
        cursor = json.load(f)
except FileNotFoundError:
    pass
cursor.setdefault("version", 1)
ch = cursor.setdefault("hooks", {})
for ev in [
    "sessionStart", "preToolUse", "postToolUse", "beforeShellExecution",
    "afterShellExecution", "afterFileEdit", "stop", "beforeSubmitPrompt",
]:
    ch[ev] = [{"command": notify}]
os.makedirs(os.path.dirname(cursor_path), exist_ok=True)
with open(cursor_path, "w") as f:
    json.dump(cursor, f, indent=2)

print("ftown hooks point at", notify)
PY`;
      bridgeExec(script, "~", bridge.bridgeId).catch(() => {});
    }
  }, [readyBridges, bridgeExec]);
}
