import type { DatabaseSync } from 'node:sqlite';

/*
 * When a ticket last changed. The table stands beside the board and leaves the number of the database format as it is:
 * an older version ignores it, so the way back from an update stays open. Boards of today never run the upgrade again,
 * therefore it is made with the first change, and reading works without it. ON DELETE CASCADE keeps an older version,
 * which knows nothing of the table, able to delete tickets. Imports and moves to another computer leave it out.
 */

/** Everything of a ticket that a person or an agent edits. Comparing it before and after leaves out repeated requests. */
export function ticketContent(db: DatabaseSync, ticketId: string): string | undefined {
  const ticket = db.prepare(`SELECT title, body, stage, assignee, parent_id,
    (SELECT count(*) FROM comments WHERE ticket_id=tickets.id) AS comments FROM tickets WHERE id=?`).get(ticketId);
  if (!ticket) return;
  const sessions = db.prepare('SELECT session_id FROM ticket_sessions WHERE ticket_id=? ORDER BY session_id').all(ticketId);
  return JSON.stringify([ticket, sessions]);
}

/** Runs inside the transaction of the change itself. */
export function noteTicketChange(db: DatabaseSync, ticketId: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_changes (
    ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE, changed_at TEXT NOT NULL)`);
  db.prepare(`INSERT INTO ticket_changes(ticket_id, changed_at) VALUES(?, ?)
    ON CONFLICT(ticket_id) DO UPDATE SET changed_at=excluded.changed_at`).run(ticketId, new Date().toISOString());
}

/** Tickets without a known change are left out: untouched since the update, or changed by an older version. */
export function readTicketChanges(db: DatabaseSync): Map<string, string> {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ticket_changes'").get()) return new Map();
  return new Map(db.prepare('SELECT ticket_id, changed_at FROM ticket_changes JOIN tickets ON tickets.id=ticket_id').all()
    .map(row => [String(row.ticket_id), String(row.changed_at)]));
}
