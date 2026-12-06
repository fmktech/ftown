import type { WorkspaceMember } from './ledger-core.js';
import type { PasskeyAssertion } from './session-protocol.js';

interface ApprovalTarget {
  inviteId: string;
  requestId: string;
  comparison: string;
  head: string;
}

export type EnrollmentRequest =
  | { op: 'create' }
  | { op: 'review' | 'cancel'; inviteId: string }
  | ({ op: 'challenge' } & ApprovalTarget)
  | ({ op: 'approve'; challengeId: string; credentialId: string; assertion: PasskeyAssertion } & ApprovalTarget);

export type EnrollmentCreated = {
  workspaceId: string;
  writer: WorkspaceMember;
  inviteId: string;
  secret: string;
  expiresAt: number;
  role: 'pq-browser';
  policy: 'standard' | 'strict';
  origin: string;
  url: string;
};
export type EnrollmentReview =
  | { status: 'waiting' }
  | ({ status: 'ready'; member: WorkspaceMember } & Omit<ApprovalTarget, 'inviteId'>);
export interface EnrollmentChallenge {
  challengeId: string;
  challenge: string;
  expiresAt: number;
  credentialIds: string[];
}
export interface EnrollmentApproved { memberId: string }
