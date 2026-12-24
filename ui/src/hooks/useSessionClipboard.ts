"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pastedImagePaths, type BridgeClipboardInfo } from "@ftown/protocol/session-images";
import { ImagePasteError, pasteUploadedImages, readImages, uploadImage, type ImageTarget } from "@/lib/session-image-upload";
import { COPY_MODES, type CopyMode } from "@/lib/terminal-clipboard";
import { usePersistentState } from "@/lib/use-persistent-state";
import type { BridgeRpc } from "./useBridgeRpc";

/** `sessionId` is the session the paste was for. */
export interface PasteNotice { tone: "busy" | "done" | "error"; text: string; sessionId: string }

export interface ImagePaste extends ImageTarget {
  files: File[];
  /** Names for the notice. */
  session: string;
  computer: string;
  /** Whether the program had bracketed paste on when the paste began. */
  bracketed: boolean;
  /** Whether the computer is known to be offline when the paste begins. */
  offline: boolean;
  /** Pastes into the terminal on screen. False when it no longer shows this session. */
  insert: (text: string) => boolean;
}

export interface SessionClipboard {
  copyMode: CopyMode;
  setCopyMode: (mode: CopyMode) => void;
  /** Whether the bridge's own computer has a clipboard programs can read; undefined when the bridge does not say. */
  hostClipboard: (bridgeId: string) => boolean | undefined;
  pasteImages: (paste: ImagePaste) => void;
  pasteNotice: PasteNotice | null;
  showPasteNotice: (notice: PasteNotice | null) => void;
}

const COPY_MODE = { deserialize: (raw: string): CopyMode => COPY_MODES.find(mode => mode.value === JSON.parse(raw))?.value ?? "auto" };

function failureText(error: unknown, { session, computer, files }: ImagePaste): string {
  const lost = files.length > 1 ? "The images were not pasted." : "The image was not pasted.";
  const reason = error instanceof ImagePasteError ? error.reason : "failed";
  switch (reason) {
    case "refused": return (error as Error).message;
    case "gone": return `${session} is no longer running. ${lost}`;
    case "denied": return `This browser is not allowed to type into sessions on ${computer}.`;
    case "unreachable": return `${computer} cannot be reached. ${lost}`;
    case "uncertain": return `${computer} did not answer. Check ${session} before you paste again.`;
    case "busy": return `${computer} is receiving too many images. Try again in a moment.`;
    case "failed": return `${computer} could not store the image. ${lost}`;
  }
}

/**
 * The clipboard of the computer the person sits at, for sessions on other computers. It lives above the terminal: an upload goes
 * on when the terminal shows another session or is replaced, and still reaches the session where it began.
 */
export function useSessionClipboard(rpc: Pick<BridgeRpc, "sendCommand" | "onResponse">, retryDelayMs?: number): SessionClipboard {
  const { sendCommand, onResponse } = rpc;
  const [copyMode, setCopyMode] = usePersistentState<CopyMode>("ftown:terminalCopy", "auto", COPY_MODE);
  const [pasteNotice, setPasteNotice] = useState<PasteNotice | null>(null);
  /** Pastes into several sessions run side by side: the progress of one does not replace the error of another. */
  const showPasteNotice = useCallback((notice: PasteNotice | null) => setPasteNotice(shown =>
    shown?.tone === "error" && notice && notice.tone !== "error" && notice.sessionId !== shown.sessionId ? shown : notice), []);
  /** What each bridge said in its last session list; null when it cannot receive images. */
  const bridges = useRef(new Map<string, BridgeClipboardInfo | null>());
  /** The last paste of each session that has one on its way. */
  const queues = useRef(new Map<string, Promise<void>>());

  useEffect(() => onResponse(response => {
    const data = response.data as { bridgeId?: unknown; sessions?: unknown; clipboard?: Partial<BridgeClipboardInfo> } | undefined;
    if (!response.success || !data || typeof data.bridgeId !== "string" || !Array.isArray(data.sessions)) return;
    const { clipboard } = data;
    bridges.current.set(data.bridgeId, clipboard?.images === true ? { images: true, host: clipboard.host !== false } : null);
  }), [onResponse]);

  const hostClipboard = useCallback((bridgeId: string) => bridges.current.get(bridgeId)?.host, []);

  const pasteImages = useCallback((paste: ImagePaste) => {
    const { bridgeId, sessionId, files, session, computer, bracketed, offline, insert } = paste;
    const known = bridges.current.get(bridgeId);
    const run = async () => {
      const images = await readImages(files);
      if (offline) throw new ImagePasteError("unreachable");
      if (known === null) { showPasteNotice({ sessionId, tone: "error", text: `Update ftown on ${computer} to paste images there.` }); return; }
      if (known === undefined) throw new ImagePasteError("unreachable");
      showPasteNotice({ sessionId, tone: "busy", text: `Sending ${images.length > 1 ? `${images.length} images` : "image"} to ${computer}…` });
      const target = { bridgeId, sessionId };
      const uploads: Array<{ uploadId: string; path: string }> = [];
      for (const bytes of images) uploads.push(await uploadImage(sendCommand, target, bytes, retryDelayMs));
      const here = insert(pastedImagePaths(uploads.map(upload => upload.path)));
      if (!here) await pasteUploadedImages(sendCommand, target, uploads.map(upload => upload.uploadId), bracketed);
      showPasteNotice({ sessionId, tone: "done", text: `${images.length > 1 ? `${images.length} images` : "Image"} pasted${here ? "" : ` into ${session}`}` });
    };
    // One paste after another in a session, so paths arrive in the order the person pasted. Other sessions do not wait for it.
    const last = (queues.current.get(sessionId) ?? Promise.resolve()).then(run)
      .catch(error => { showPasteNotice({ sessionId, tone: "error", text: failureText(error, paste) }); })
      .finally(() => { if (queues.current.get(sessionId) === last) queues.current.delete(sessionId); });
    queues.current.set(sessionId, last);
  }, [sendCommand, retryDelayMs, showPasteNotice]);

  return useMemo(() => ({ copyMode, setCopyMode, hostClipboard, pasteImages, pasteNotice, showPasteNotice }),
    [copyMode, setCopyMode, hostClipboard, pasteImages, pasteNotice, showPasteNotice]);
}
