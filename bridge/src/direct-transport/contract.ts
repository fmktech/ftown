export * from '../protocol/direct-transport.js';

export const ICE_DISCONNECT_GRACE_MS = 10_000;

export type TerminalTransportMode = 'direct' | 'centrifugo' | 'connecting';
