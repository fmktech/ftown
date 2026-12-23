---
type: investigation
symptom: "Broker outage traffic test sometimes gets RendezvousBrokerError instead of BrokerCooldownError"
slug: broker-outage-test-phase
date: 2026-12-23T10:53:27Z
git_commit: 5cd410c
branch: fix/p2p-reach
status: resolved
hypotheses_formed: 3
hypotheses_rejected: 2
hypotheses_proven: 1
---

# Outage assertion depends on randomized retry phase

## Symptom

Full isolated-home bridge run: 4009 tests, 3994 pass, 1 fail, 14 optional skips.

Observed: `The error is expected to be an instance of "BrokerCooldownError". Received "RendezvousBrokerError"` at `bridge/src/workspace/vercel-traffic-budget.test.ts:329`.
Expected: a new broker client is rejected locally without another request.
Delta: the assertion runs after a simulated hour, which may end after the shared cooldown expires.

## Reproduction

Node v24.22.1, bridge dependencies from lockfile, temporary HOME/project path and FTown bridge selectors unset.

`cd bridge; node --import 'data:text/javascript,Math.random=()=>0' --import tsx --test --test-name-pattern='a broker outage does not turn into a request storm' src/workspace/vercel-traffic-budget.test.ts`

Root observed deterministic failure with random=0: `Received "RendezvousBrokerError"`, line329. Same command with random=0.999 passed1/1. Unseeded isolated run also passed1/1, while the full run failed. No source modifications preceded this log.

## Hypotheses

### H1: an external service outage causes the assertion failure

- Layer: integration/environment.
- Prediction: the failure requires a real broker request.
- Verification: read test lines326-329 and `twoAway` lines281-310.
- Evidence: `fetch: async () => { calls++; return Response.json({ error: 'unavailable' }, { status: 503 }); }`; `t.mock.method(globalThis, 'fetch', options.fetch ?? fakeBroker(tally).fetch)`.
- Verdict: REJECTED. The failing test replaces all fetches with a local response.

### H2: the shared broker gate does not suppress concurrent-origin requests

- Layer: product logic/state.
- Prediction: after a known503, an immediate second request to the same origin reaches fetch.
- Verification: root called compiled brokerFetch twice with two paths and one counted fake503 fetcher.
- Evidence: `Shared gate: calls=1, immediate next origin request rejected with BrokerCooldownError`.
- Verdict: REJECTED. Product cooldown sharing works when its precondition is established.

### H3: the test assumes a randomized cooldown is active at an arbitrary measurement boundary

- Layer: test observation/timing.
- Prediction: varying only Math.random changes the final assertion, with the traffic bound still passing.
- Verification: isolated preloader experiments above; inspected broker-gate.ts cooldown calculation and twoAway's one-hour loop.
- Evidence: random0 fails final assertion; random0.999 passes. Product code sets `current.until = Date.now() + Math.round(wait * (0.8 + Math.random() * 0.4))`; the test advances a whole hour and unconditionally expects current time below that deadline.
- Verdict: PROVEN.

## 5 Whys

1. The final grant can reach mocked fetch because the previous cooldown expired.
2. The simulation stops at a fixed one-hour boundary, independent of retry deadline.
3. Retry deadlines vary with deliberate production jitter.
4. The test asserts a local cooldown without first establishing a recent failure.
5. Traffic-budget measurement and immediate cooldown-sharing verification were combined without controlling the latter's timing precondition.

## Falsification

Holding source, fake responses, clock advancement and environment constant while switching only jitter0 to0.999 changes failure to success. A direct known-failure/next-call experiment confirms the gate's actual contract. This isolates randomized test phase rather than a missing production cooldown.

## Fix boundary

Worker B exclusively acquires `bridge/src/workspace/vercel-traffic-budget.test.ts`. Keep all hourly request-budget assertions and cooldown type assertions. After the measurement, explicitly establish a fresh failed request under a known empty gate, then verify an independent client is locally rejected and no extra fetch occurred. No production backoff changes, longer sleeps, weakened bounds or retry loops. Run deterministic low/high jitter reproductions plus repeated/parallel targeted checks before full-suite rerun. Root executes runtime tests.

## Resolution

Worker B changed only the traffic-budget test. The measurement keeps its original 10–30 request bound. A fresh503 now establishes the cooldown precondition, then a separate client must be locally refused with exactly no further fetch. Independent review approved; file lease released.

Root repeated low/high-jitter reproductions eight times with four parallel processes:8/8 passed. Entire traffic-budget file:6/6 passed. Bridge tsc passed. Final full bridge suite:3995 passed,14 optional skips,0 failures. PR CI is recorded in the task handoff; no production broker code changed.
