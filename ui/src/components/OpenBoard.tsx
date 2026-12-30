"use client";

import { type ComponentProps, useEffect, useLayoutEffect, useRef } from "react";
import { useLatePart } from "@/hooks/useManagement";
import { type Board, boardHere, loadBoard } from "@/lib/board-loader";
import { StillLoading } from "./Later";

type Props = Omit<ComponentProps<Board["ProjectBoardPanel"]>, "takesKeyboard">;

/** The board of a project. Its code loads after the first terminal, nearly always it is here already. */
export function OpenBoard(props: Props) {
  const { parts, failed, again } = useLatePart(loadBoard, boardHere), busy = useRef(false);
  if (parts) return <parts.ProjectBoardPanel {...props} takesKeyboard={() => !busy.current} />;
  return <Waiting name={props.project.name} failed={failed} again={again} close={props.close} left={inUse => { busy.current = inUse; }} />;
}

/** `left`: the board is here. Is somebody busy at another place by now? */
function Waiting({ name, failed, again, close, left }: { name: string; failed: boolean; again: () => void; close: () => void; left: (inUse: boolean) => void }) {
  const panel = useRef<HTMLElement>(null), tell = useRef(left);
  useEffect(() => { panel.current?.focus(); }, []);
  useLayoutEffect(() => {
    const here = panel.current;
    return () => { const at = document.activeElement; tell.current(!!at && at !== document.body && !here?.contains(at)); };
  }, []);
  return <section ref={panel} tabIndex={-1} aria-labelledby="project-board-title" className="flex min-h-0 min-w-0 flex-1 flex-col items-start p-5 outline-none">
    <h2 id="project-board-title" className="max-w-full truncate text-lg font-semibold">{name}<span className="sr-only"> board</span></h2>
    <StillLoading failed={failed} again={again} close={close} />
  </section>;
}
