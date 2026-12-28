/*
 * get_project_digests: a glance at the boards and discussions of several projects, asked again every minute.
 * Everything is cut to a few lines, and an unchanged project costs only its mark.
 */

export const DIGEST_PROJECTS = 50;
/** Bytes of JSON: for one project, and for the whole answer. */
export const DIGEST_BYTES = 2048;
export const DIGEST_ANSWER_BYTES = 8192;

export interface DigestQuestion {
  /** In the order of importance: what does not fit into the answer is left from the end. */
  projects: { projectId: string; /** the mark of the digest the asker already has */ mark?: string }[];
}

export interface DigestAnswer {
  projects: (
    | { projectId: string; mark: string; unchanged: true }
    | { projectId: string; mark: string; digest: ProjectDigest }
    /** This project cannot be read: deleted, moved to another computer, or not here. The others are answered. */
    | { projectId: string; error: string })[];
  /** Projects that did not fit, or for which there was no time. Ask for them again. */
  left: string[];
}

export interface ProjectDigest {
  /** Missing when the project has no board. */
  board?: {
    ticketCount: number;
    /** In the order of the board. A blocked ticket counts under "Blocked", as the board shows it. */
    columns: { id: string; label: string; count: number }[];
    /** Columns that did not fit. */
    moreColumns?: number;
    /** The newest known change of a ticket. Missing when none is known: untouched since the update. */
    changedAt?: string;
    /** At most three, the last changed one first. Only tickets with a known change. */
    tickets: { id: string; title: string; column: string; changedAt: string; sessionIds: string[]; moreSessions?: number }[];
  };
  /** The thread with the newest post, in a channel that is not archived. */
  thread?: {
    id: string; channelId: string; title: string;
    /** The last two at most, the older one first. */
    posts: { id: string; text: string; author: { name: string; bridgeId?: string; sessionId?: string }; createdAt: string }[];
  };
  /** The newest post after the last word of the person, in a thread where the person wrote. */
  answered?: { threadId: string; postId: string; createdAt: string };
}
