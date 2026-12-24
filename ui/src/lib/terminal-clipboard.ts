/** Rules for what a paste means and what a program in the terminal may copy. The clipboard is always this computer's own. */

import type { ShellType } from "@/types";

/** Sessions that run Claude Code, some with another provider. */
export const CLAUDE_CODE_SHELLS: ReadonlySet<ShellType> = new Set<ShellType>(["claude", "zai", "kimi", "deepseek", "fireworks"]);

/** Longest text a program may put on the clipboard, in UTF-16 units. */
export const COPY_MAX_CHARS = 1_000_000;

export type CopyMode = "auto" | "ask" | "off";
export const COPY_MODES: ReadonlyArray<{ value: CopyMode; label: string }> = [
  { value: "auto", label: "Automatic" }, { value: "ask", label: "Always ask" }, { value: "off", label: "Off" },
];

export type Osc52 = { kind: "text"; text: string } | { kind: "too_large" } | { kind: "ignored" };

/**
 * A program's copy request: `<selection>;<base64>`. tmux leaves the selection empty. A read request ("?") is ignored like any
 * other content that is not text: nothing is ever sent back.
 */
export function parseOsc52(data: string): Osc52 {
  const split = data.indexOf(";");
  const selection = data.slice(0, Math.max(split, 0));
  const content = data.slice(split + 1);
  if (split < 0 || (selection !== "" && selection !== "c") || !content || content === "?") return { kind: "ignored" };
  // UTF-8 takes at most three bytes per UTF-16 unit, and base64 four characters for three bytes.
  if (content.length > COPY_MAX_CHARS * 4) return { kind: "too_large" };
  try {
    const bytes = Uint8Array.from(atob(content), char => char.charCodeAt(0));
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text) return { kind: "ignored" };
    return text.length > COPY_MAX_CHARS ? { kind: "too_large" } : { kind: "text", text };
  } catch { return { kind: "ignored" }; }
}

export type PasteChoice = { kind: "text"; text: string } | { kind: "files"; files: File[] } | { kind: "empty" };

/** Text wins over a picture of it (a spreadsheet offers both). A copied file also brings its name as text: then the file wins. */
export function choosePaste(text: string, files: File[]): PasteChoice {
  if (!files.length) return text ? { kind: "text", text } : { kind: "empty" };
  const names = (values: string[]) => values.map(value => value.normalize("NFC")).sort().join("\n");
  const onlyNames = names(text.split(/[\r\n]+/).filter(Boolean)) === names(files.map(file => file.name));
  return text && !onlyNames ? { kind: "text", text } : { kind: "files", files };
}

/** Must run inside the paste event: the browser empties the data afterwards. */
export function pasteEventContent(event: ClipboardEvent): PasteChoice {
  const data = event.clipboardData;
  if (!data) return { kind: "empty" };
  const files = data.files.length ? [...data.files]
    : [...data.items].filter(item => item.kind === "file").flatMap(item => item.getAsFile() ?? []);
  return choosePaste(data.getData("text/plain"), files);
}

/** Reads this computer's clipboard for a key press that the browser does not treat as a paste. Rejects when it refuses. */
export async function readLocalClipboard(): Promise<PasteChoice> {
  const items = await navigator.clipboard.read();
  let text = ""; const files: File[] = [];
  for (const item of items) {
    if (!text && item.types.includes("text/plain")) text = await blobText(await item.getType("text/plain"));
    const type = item.types.find(value => value.startsWith("image/"));
    if (type) files.push(new File([await item.getType(type)], "image", { type }));
  }
  return choosePaste(text, files);
}

const blobText = async (blob: Blob) => new TextDecoder().decode(await blob.arrayBuffer());

/** Ctrl+V is the browser's own paste key everywhere but on Apple devices. */
export const isApplePlatform = (): boolean => /mac|iphone|ipad/i.test(navigator.platform);
