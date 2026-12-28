import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { z } from 'zod';
import { DIGEST_ANSWER_BYTES, DIGEST_BYTES, DIGEST_PROJECTS, type DigestAnswer, type ProjectDigest } from './project-digest-protocol.js';
import { readTicketChanges } from './ticket-changes.js';

const question = z.object({
  projects: z.array(z.object({ projectId: z.uuid(), mark: z.string().max(64).optional() }).strict()).min(1).max(DIGEST_PROJECTS)
    .refine(projects => new Set(projects.map(project => project.projectId)).size === projects.length, 'A project is asked for twice'),
}).strict();

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** Counts whole characters, so none is cut in half. */
function cut(text: string, length: number): string {
  // A character takes at most two places, so the rest of a long text need not be looked at.
  const characters = [...text.slice(0, 2 * length + 2)];
  return characters.length > length ? characters.slice(0, length - 1).join('') + '…' : text;
}

function readBoard(db: DatabaseSync): ProjectDigest['board'] {
  if (!db.prepare('SELECT board_enabled FROM project').get()!.board_enabled) return;
  // Where the board shows a ticket: a blocked one under "Blocked", if there is such a column.
  const shown = `CASE WHEN EXISTS(SELECT 1 FROM board_columns WHERE id='Blocked')
    AND EXISTS(SELECT 1 FROM ticket_sessions s WHERE s.ticket_id=t.id AND s.blocked=1) THEN 'Blocked' ELSE t.stage END`;
  const counts = new Map(db.prepare(`SELECT ${shown} AS place, count(*) AS n FROM tickets t GROUP BY place`).all()
    .map(row => [String(row.place), Number(row.n)]));
  const columns = db.prepare('SELECT id, label FROM board_columns ORDER BY position').all()
    .map(row => ({ id: String(row.id), label: String(row.label), count: counts.get(String(row.id)) ?? 0 }));
  const newest = [...readTicketChanges(db)].sort(([a, at], [b, bt]) => at < bt ? 1 : at > bt ? -1 : a < b ? -1 : 1).slice(0, 3);
  const tickets = newest.map(([id, changedAt]) => {
    const row = db.prepare(`SELECT title, ${shown} AS place FROM tickets t WHERE id=?`).get(id)!;
    const sessions = db.prepare('SELECT session_id FROM ticket_sessions WHERE ticket_id=? ORDER BY rowid').all(id).map(s => String(s.session_id));
    return { id, title: cut(String(row.title), 80), column: String(row.place), changedAt, sessionIds: sessions.slice(0, 3),
      ...(sessions.length > 3 && { moreSessions: sessions.length - 3 }) };
  });
  return { ticketCount: [...counts.values()].reduce((sum, n) => sum + n, 0), columns, ...(newest[0] && { changedAt: newest[0][1] }), tickets };
}

const inOpenThread = `JOIN discussion_threads t ON t.id=p.thread_id JOIN discussion_channels c ON c.id=t.channel_id AND c.archived=0`;

function readThread(db: DatabaseSync): ProjectDigest['thread'] {
  const thread = db.prepare(`SELECT t.id, t.channel_id, t.title FROM discussion_posts p ${inOpenThread}
    ORDER BY p.seq DESC LIMIT 1`).get();
  if (!thread) return;
  const posts = db.prepare('SELECT * FROM discussion_posts WHERE thread_id=? ORDER BY seq DESC LIMIT 2').all(thread.id).reverse().map(row => {
    const author = JSON.parse(String(row.author)) as { name: string; bridgeId?: string; sessionId?: string };
    return { id: String(row.id), text: cut(String(row.text), 120), author: { ...author, name: cut(author.name, 40) }, createdAt: String(row.created_at) };
  });
  return { id: String(thread.id), channelId: String(thread.channel_id), title: cut(String(thread.title), 80), posts };
}

/** The person is an author without agent and computer. The name says nothing: an agent can be called "User". */
function readAnswered(db: DatabaseSync): ProjectDigest['answered'] {
  const row = db.prepare(`WITH mine AS (SELECT thread_id, max(seq) AS seq FROM discussion_posts
      WHERE json_extract(author,'$.sessionId') IS NULL AND json_extract(author,'$.bridgeId') IS NULL GROUP BY thread_id)
    SELECT p.id, p.thread_id, p.created_at FROM mine JOIN discussion_posts p ON p.thread_id=mine.thread_id AND p.seq>mine.seq
      ${inOpenThread} ORDER BY p.seq DESC LIMIT 1`).get();
  return row && { threadId: String(row.thread_id), postId: String(row.id), createdAt: String(row.created_at) };
}

/** Takes away until it fits, the least important first: posts, agents, tickets, columns. */
function fit(digest: ProjectDigest): ProjectDigest {
  const { board, thread } = digest;
  function* steps() {
    if (thread) {
      for (const post of thread.posts) post.text = cut(post.text, 60);
      yield;
      while (thread.posts.length) { thread.posts.shift(); yield; }
    }
    if (!board) return;
    for (const most of [1, 0]) {
      for (const ticket of board.tickets) {
        const more = ticket.sessionIds.length - most;
        if (more <= 0) continue;
        ticket.sessionIds.length = most;
        ticket.moreSessions = (ticket.moreSessions ?? 0) + more;
      }
      yield;
    }
    while (board.tickets.length) { board.tickets.pop(); yield; }
    while (board.columns.length) { board.columns.pop(); board.moreColumns = (board.moreColumns ?? 0) + 1; yield; }
  }
  const step = steps();
  while (bytes(digest) > DIGEST_BYTES && !step.next().done);
  return digest;
}

/** Reads what is stored. It does not look at the agents and writes nothing. */
export function readProjectDigest(db: DatabaseSync): ProjectDigest {
  const board = readBoard(db), thread = readThread(db), answered = readAnswered(db);
  return fit({ ...(board && { board }), ...(thread && { thread }), ...(answered && { answered }) });
}

/** Reading time for one question, without the pauses. */
const READING_MS = 100;

/** Large boards are read in steps: after each project everything else that waits gets its turn. */
export async function answerDigests(payload: unknown, read: (projectId: string) => ProjectDigest, now = () => performance.now()): Promise<DigestAnswer> {
  const parsed = question.safeParse(payload);
  if (!parsed.success) throw new Error('Invalid project digest request');
  const answer: DigestAnswer = { projects: [], left: parsed.data.projects.map(project => project.projectId) };
  let reading = 0;
  for (const { projectId, mark: known } of parsed.data.projects) {
    if (answer.projects.length) {
      if (reading >= READING_MS) break;
      await nextTurn();
    }
    const start = now();
    let entry: DigestAnswer['projects'][number];
    try {
      const digest = read(projectId);
      // A mark of the finished digest cannot be wrong, whatever changed it, also a computer that went back to an older version.
      const mark = createHash('sha256').update(JSON.stringify(digest)).digest('hex').slice(0, 32);
      entry = mark === known ? { projectId, mark, unchanged: true } : { projectId, mark, digest };
    } catch (error) {
      entry = { projectId, error: cut(error instanceof Error ? error.message : String(error), 120) };
    }
    reading += now() - start;
    const place = answer.left.indexOf(projectId);
    answer.left.splice(place, 1);
    answer.projects.push(entry);
    if (bytes(answer) <= DIGEST_ANSWER_BYTES) continue;
    answer.projects.pop();
    answer.left.splice(place, 0, projectId);
  }
  return answer;
}
