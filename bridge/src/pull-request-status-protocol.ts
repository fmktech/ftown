/** Cached read-only GitHub status; never contains credentials or check logs. */
export type PullRequestState = 'in_progress' | 'failed' | 'passed' | 'merged' | 'closed' | 'unknown';
export type PullRequestStatusReason = 'no_checks' | 'unavailable' | 'rate_limited' | 'unauthenticated';
export interface PullRequestStatus {
  url: string;
  state: PullRequestState;
  checkedAt: string | null;
  stale: boolean;
  reason?: PullRequestStatusReason;
  /** Beside `unknown`, because pages from before it do not take a state they do not know: a check was cancelled and nothing replaced it. */
  checks?: 'cancelled';
}
export interface GetPullRequestStatusesPayload {
  bridgeId: string;
  sessionIds: string[];
}
export interface PullRequestStatusesResponse {
  bridgeId: string;
  statuses: PullRequestStatus[];
  /** Earliest useful refresh; ISO timestamp. Clients must not force a refresh. */
  nextRefreshAt: string;
}
