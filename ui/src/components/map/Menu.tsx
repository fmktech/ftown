import { useEffect, useRef, type ReactNode } from "react";
import "./bars.css";
import { Icon, type IconName } from "./icons";

/** A panel over the map. It takes the focus, Esc closes it, and the focus goes back to the button that opened it. */
export function Panel({ name, icon, side, onClose, children }: { name: string; icon: IconName; side: "left" | "right"; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const opener = document.activeElement, element = panel.current;
    element?.focus();
    return () => {
      // Only if the focus is not somewhere else by now, for example in a window that the panel opened.
      if (opener instanceof HTMLElement && opener.isConnected && (document.activeElement === document.body || element?.contains(document.activeElement))) opener.focus();
    };
  }, []);
  return <section ref={panel} tabIndex={-1} role="dialog" aria-label={name} className={`m2-panel m2-at-${side}`}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault(); event.stopPropagation(); close.current();
    }}>
    <header><Icon name={icon} /><h2>{name}</h2><button type="button" className="m2-button" aria-label={`Close ${name.toLowerCase()}`} title={`Close ${name.toLowerCase()} (Esc)`} onClick={onClose}><Icon name="close" /></button></header>
    <div className="m2-body">{children}</div>
  </section>;
}

/** What the menu can do. An entry whose action is missing is not shown. */
export interface MenuActions {
  openComputers: () => void;
  openSkills?: () => void;
  openModels?: () => void;
  openSecurity?: () => void;
  connectComputer?: () => void;
  /** Loads the page again. */
  reconnect?: () => void;
  openStartDetails?: () => void;
  newProject?: () => void;
  showProject: (name: string) => void;
  toggleWorkers: () => void;
  toggleBoards: () => void;
  toggleTalks: () => void;
  openList: () => void;
  leave?: () => void;
}
export interface MenuProps {
  computers: number; offline: number;
  /** Computers with a newer version ready. */
  updates: number;
  hiddenProjects: readonly string[];
  workers: "folded" | "shown";
  /** Boards and discussions beside the agents, while something happens there. */
  boards: boolean; talks: boolean;
  /** Today's switches: copying, notifications. */
  settings?: ReactNode;
  /** "Return to computers", "Disconnect", "Disconnect and clear saved data". */
  leaveLabel: string;
  actions: MenuActions;
  onClose: () => void;
}

function Entry({ icon, name, text, onClick }: { icon: IconName; name: string; text?: string; onClick?: () => void }) {
  if (!onClick) return null;
  return <li><button type="button" className="m2-entry" onClick={onClick}><Icon name={icon} /><span><b>{name}</b>{text && <small>{text}</small>}</span></button></li>;
}

function Switch({ name, text, on, onClick }: { name: string; text: string; on: boolean; onClick: () => void }) {
  return <button type="button" role="switch" aria-checked={on} className="m2-entry m2-switch" onClick={onClick}><span><b>{name}</b><small>{text}</small></span><i aria-hidden="true" /></button>;
}

/** The way to everything that has no place on the map. Each entry opens the window of today's page. */
export function Menu({ computers, offline, updates, hiddenProjects, workers, boards, talks, settings, leaveLabel, actions, onClose }: MenuProps) {
  /** Closed first, so that a window opened by it gives the focus back to the menu button and not to an entry that is gone. */
  const go = (action?: () => void) => action && (() => { onClose(); action(); });
  const reach = offline ? `${computers - offline} of ${computers} in reach` : `All ${computers} in reach`;
  return <Panel name="Menu" icon="menu" side="left" onClose={onClose}>
    <ul>
      <Entry icon="computer" name="Computers" text={`${reach}${updates ? `, ${updates} can be updated` : ""}`} onClick={go(actions.openComputers)} />
      <Entry icon="plus" name="Connect a computer" onClick={go(actions.connectComputer)} />
      <Entry icon="revive" name="Reconnect and refresh" text="Loads this page again" onClick={actions.reconnect} />
      <Entry icon="skills" name="Skills" text="Compare, share and choose versions" onClick={go(actions.openSkills)} />
      <Entry icon="route" name="Accounts and models" text="Which model does which work" onClick={go(actions.openModels)} />
      <Entry icon="shield" name="Security and devices" text="Who may open your workspace" onClick={go(actions.openSecurity)} />
      <Entry icon="folder" name="New project" onClick={go(actions.newProject)} />
      <Entry icon="doc" name="Start details" onClick={go(actions.openStartDetails)} />
    </ul>
    <h3>On the map</h3>
    <Switch name="Show all workers" text="Otherwise a manager is one tile" on={workers === "shown"} onClick={actions.toggleWorkers} />
    <Switch name="Show boards" text="When a ticket changed in the last 3 hours" on={boards} onClick={actions.toggleBoards} />
    <Switch name="Show discussions" text="When somebody wrote in the last 3 hours, or answered you" on={talks} onClick={actions.toggleTalks} />
    {hiddenProjects.length > 0 && <><h3>Hidden projects</h3><ul>{hiddenProjects.map(name => <Entry key={name} icon="revive" name={name || "No project"} text="Show it on the map again" onClick={() => actions.showProject(name)} />)}</ul></>}
    {settings && <><h3>Settings</h3><div className="m2-today">{settings}</div></>}
    <ul className="m2-last">
      <Entry icon="left" name="Back to the list view" onClick={go(actions.openList)} />
      <Entry icon="off" name={leaveLabel} onClick={go(actions.leave)} />
    </ul>
  </Panel>;
}
