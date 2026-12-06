import type { WorkspaceMember } from './ledger-core.js';
import type { PasskeyAssertion } from './session-protocol.js';

export const ENROLLMENT_CAPABILITY_REQUEST = { type: 'workspace-enrollment-capability', version: 1 } as const;
export interface EnrollmentCapability { enrollment: 1 }

interface ApprovalTarget {
  inviteId: string;
  requestId: string;
  comparison: string;
  head: string;
}

export type EnrollmentRequest =
  | { op: 'create' }
  | { op: 'review'; inviteId: string }
  | { op: 'cancel'; inviteId: string }
  | ({ op: 'challenge' } & ApprovalTarget)
  | ({ op: 'approve'; challengeId: string; credentialId: string; assertion: PasskeyAssertion } & ApprovalTarget);

export interface EnrollmentCreated {
  url: string;
  inviteId: string;
  expiresAt: number;
}
export type EnrollmentReview =
  | { status: 'waiting' }
  | ({ status: 'approved' } & EnrollmentApproved)
  | ({ status: 'ready'; member: WorkspaceMember } & Omit<ApprovalTarget, 'inviteId'>);
export interface EnrollmentChallenge {
  challengeId: string;
  challenge: string;
  expiresAt: number;
  credentialIds: string[];
}
export interface EnrollmentApproved { memberId: string }
