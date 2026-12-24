import type { HookEvent } from './local-api-server.js';

/**
 * The dashboard's copy of a hook event. `at` is when the bridge received it: dashboards replay the channel's history when
 * they connect, so the arrival of an event says nothing about when the agent was active.
 */
export function hookPublication(event: HookEvent, receivedAt: number, usage?: unknown): Record<string, unknown> {
  return {
    type: 'hook_event',
    eventName: event.eventName,
    data: event.data,
    at: new Date(receivedAt).toISOString(),
    ...(usage ? { usage } : {}),
  };
}
