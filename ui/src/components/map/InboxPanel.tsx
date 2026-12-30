import type { ComponentProps } from "react";
import { SessionInboxPage } from "../SessionInbox";
import { Panel } from "./Menu";
import "./answers.css";

/** Today's inbox in the colours of the map. It stays the only one: typed text, closed messages and answers are handled there. */
export function InboxPanel(props: Omit<ComponentProps<typeof SessionInboxPage>, "open">) {
  return <Panel name="Inbox" icon="inbox" side="right" onClose={props.onClose}><div className="m2-today m2-inbox-today attention-pane"><SessionInboxPage {...props} open /></div></Panel>;
}
