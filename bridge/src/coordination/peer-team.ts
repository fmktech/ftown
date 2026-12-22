import { z } from 'zod';
import { TREE_EVENT_KINDS } from './contract.js';

export const TEAM_EVENT_PATH = '/api/team-event';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
export const teamEvent = z.object({
  manager: id, deliveryId: z.string().uuid(),
  event: z.object({ sessionId: id, sessionName: z.string().max(200), kind: z.enum(TREE_EVENT_KINDS),
    summary: z.string().max(1000), ref: z.string().max(1000).optional() }).strict(),
}).strict();
