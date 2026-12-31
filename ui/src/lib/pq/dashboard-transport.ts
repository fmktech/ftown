import { ConnectionProblem } from './connection-problem';
import { ENROLLMENT_CAPABILITY_REQUEST, type EnrollmentRequest } from '../../../../bridge/src/workspace/pq/enrollment-rpc';
import type { BrowserSession, SessionSocket } from '../../../../bridge/src/workspace/pq/session-client';
import { RelayAuthorizationError } from '../../../../bridge/src/workspace/pq/relay-client';
import type { WebSocketLike } from '../direct-transport/loopback-peer';
import type { DeviceConnection, Reach } from './workspace-connection';
import { recentBrokerRequests } from '../../../../bridge/src/workspace/pq/broker-gate';
import { DropPause, TOLD_FROM_MS } from './drop-pause';
import { onWebBack, webSilent } from './web-reach';
import { openDirectCarrier, type DirectCarrier } from './direct-carrier';

/** So many requests within a minute are a lot for one page. */
const BUSY_REQUESTS = 15;
/**
 * An interrupted direct connection has this long to answer once the computer has answered over the relay. Without that answer the
 * computer itself is away: changing would only lose the input that is already on its way, so there is a longer limit.
 */
export const INTERRUPTED_WITH_RELAY_MS = 3_500;
export const INTERRUPTED_MAX_MS = 30_000;
/** What arrives sooner after a silence began may have waited for the page. Later it shows that the connection is only busy. */
export const STALE_MS = 1_000;
/** Typed input got no answer, and for so long nothing has come in on the direct connection: it is asked whether it is still there. */
export const STILL_MS = 2_000;
/** Between two looks at what has come in on a direct connection. */
export const LOOK_MS = 500;
/** Without a relay, a direct connection that is just being prepared has this long to get ready before the relay is dialled again. */
export const PREPARE_ALONE_MS = 3_000;

/** Nothing at all over the relay for so long while something was asked: the page looks for the computer in its own network as well. */
export const SILENT_RELAY_MS = 4_000;
/** Pauses between those looks while the relay stays silent. The last one repeats. */
export const NEARBY_PAUSES_MS = [10_000, 20_000, 30_000];

/** Asked for so long, neither the relay nor a direct connection has brought anything: the relay is dialled once more, beside the old connection. */
export const BESIDE_AFTER_MS = 3_000;
/** Pause after such a dial that got nowhere, as without a network. Doubles. */
export const BESIDE_AGAIN_MS = 3_000;
/** Pause after one that was not needed, since the old connection answered in the end. Doubles. */
export const BESIDE_NEEDLESS_MS = 30_000;
const BESIDE_MAX_MS = 5 * 60_000;
/**
 * Both ways were asked and the computer has answered over the relay: a direct connection that brings nothing for so long after that lets the
 * relay carry the terminals. It is not closed, so a wrong alarm on a bad line costs one change of the way and no connection.
 */
export const LEAD_MS = 1_000;
/** While it rests it is asked again so long after each answer, */
export const REST_ASK_MS = 5_000;
/** and carries the terminals again after so many answers in a row. Twice as many each time it falls silent again soon after that. */
export const REST_ANSWERS = 3;
const REST_MOST_ANSWERS = 48;
/** An answer that took longer than this begins the row anew. */
export const REST_LATE_MS = 2_500;
/** A direct connection that has carried the terminals for so long since it came back is trusted as at first. */
export const TRUSTED_AGAIN_MS = 5 * 60_000;

/** After an address change the other computers are asked within this time, not all in one moment. */
const OTHERS_WITHIN_MS = 2_000;

/** Without internet a lost computer is looked for in the own network all the time. After ten tries it is more likely gone, or this is another network. */
export const LONELY_TRIES = 10, LONELY_PAUSE_MS = 120_000;

export type Waiting = false | 'long' | 'asked';
export type WorkspacePath = 'Direct connection' | 'Encrypted relay' | 'Reconnecting';

/** The session that authenticates a socket owns it. Reattachment requests a fresh terminal screen. */
export function workspaceDashboardTransport(initial: DeviceConnection, signal: AbortSignal, options: {
  reconnect(reach: Reach): Promise<DeviceConnection>; changed(path: WorkspacePath): void; locked(): void; unavailable(): void;
  /**
   * Opens what the terminals need over a proven direct connection while the relay still carries them, so that the change itself is
   * short. Rejects when it cannot be opened; it is then dropped and the relay stays.
   */
  prepare?(socket: (pairId: string) => WebSocketLike): Promise<void>;
  /** Runs `change` once typed input has arrived over the old connection, and keeps newer input back for the new one. Without a call the old one stays. */
  handover?(change: () => void, usable: () => boolean, silent: () => boolean): Promise<void>;
  /** A connection over the network that both are in, which needs neither the relay nor the internet. Null: no way is known. */
  nearby?(signal: AbortSignal): Promise<DirectCarrier> | null;
  /** The computer and this device have proved themselves on it. */
  nearbyStands?(): void;
  /** The relay owes an answer for some seconds. It is not given up: on a slow line the answer still comes. */
  doubted?(doubted: boolean): void;
  /**
   * True: the connection is silent, or not proven since the page was away. False: it answered. When it ends instead, `changed` follows.
   * `returned`: only because the page was away. It may well be alive.
   */
  interrupted?(silent: boolean, returned?: boolean): void;
  /** Waits for some time before it dials again. `asked`: somebody has asked for it sooner. */
  waiting?(waiting: Waiting): void;
  /** One of its terminals is on the page. */
  shown?(): boolean;
  /** Whether typed input stays complete and in order when the terminals change to the relay without a word from the direct connection. */
  stepsAside?(): boolean;
  /** The connection that stepped aside has answered, or it ended: nothing it was given before the change can arrive any more. */
  emptied?(): void;
  /** The relay carries the terminals as before, but over a new connection. */
  relayReplaced?(): void;
  /** The old connection to the relay was dead and a new one stands: those of the other computers may be dead as well. */
  others?(): void;
}) {
  let relay: DeviceConnection | undefined;
  let direct: BrowserSession | undefined, line: DirectCarrier | undefined;
  // A direct upgrade may land between displaying a comparison and confirming it.
  let approval: { id: string; session: BrowserSession } | undefined;
  let busy = false, retryMs = 1000, hostOnly = true;
  let restoreRelay = false;
  let preparing: BrowserSession | undefined;
  /** A direct connection that fell silent while the computer answers over the relay. It carries nothing until it has proved itself again. */
  interface Resting { session: BrowserSession; carrier: DirectCarrier; askedAt?: number; movedAt: number; received?: number; answers: number; ready: boolean; emptied?: boolean; timer?: ReturnType<typeof setTimeout>; look?: ReturnType<typeof setTimeout> }
  let resting: Resting | undefined, answersWanted = REST_ANSWERS, backAt = -Infinity;
  // Each relay dial mints a broker token. A relay that drops soon after it opened (a suspended phone, a
  // refused stream) must not end the pauses, or reconnects run at network speed.
  const pause = new DropPause(() => recentBrokerRequests(location.origin) > BUSY_REQUESTS);
  /** `dialAt`: until then the relay is not dialled after it dropped. */
  let relayOpenedAt = 0, dialAt = 0, lonely = 0;
  let waiting: Waiting = false;
  const wait = (next: Waiting) => { if (waiting !== next) { waiting = next; options.waiting?.(next); } };
  let timer: ReturnType<typeof setTimeout>;
  const unlock = initial.session.unlockState;
  const unlockUntil = unlock.unlocked ? unlock.until : Date.now();
  let unlockTimer: ReturnType<typeof setTimeout>;
  const scheduleUnlockExpiry = () => {
    // Browser timers take a signed 32-bit delay, which is shorter than 30 days.
    unlockTimer = setTimeout(() => {
      if (Date.now() >= unlockUntil) options.locked();
      else scheduleUnlockExpiry();
    }, Math.max(0, Math.min(unlockUntil - Date.now(), 0x7fffffff)));
  };
  scheduleUnlockExpiry();
  /** The open sockets by what closes them, each with the session that carries it. */
  const sockets = new Map<() => void, BrowserSession>();
  const current = () => {
    const session = direct ?? relay?.session;
    if (!session?.unlockState.unlocked) throw new Error('Workspace session unavailable');
    return session;
  };
  /** A local connection is direct already: nothing to improve. When it ends, both ways are tried again. */
  const pathOf = (link: DeviceConnection): WorkspacePath => link.local ? 'Direct connection' : 'Encrypted relay';
  /** Since when the computer owes an answer over the relay, while that is all there is. */
  let askedAt: number | undefined, askTimer: ReturnType<typeof setTimeout> | undefined;
  let doubting = false, looks = 0, lookAt = 0, lookNearby = false;
  let upgrade: AbortController | undefined;
  const trust = () => {
    clearTimeout(askTimer); askedAt = undefined; looks = 0; lookNearby = false;
    if (doubting) { doubting = false; options.doubted?.(false); }
  };
  const asked = () => {
    if (askedAt !== undefined || direct || !relay || relay.local || !options.nearby || signal.aborted) return;
    askedAt = Date.now();
    askTimer = setTimeout(lookAtRelay, SILENT_RELAY_MS);
  };
  function lookAtRelay() {
    if (askedAt === undefined || !relay || direct || signal.aborted) return trust();
    // Anything counts: an answer can wait behind a lot of output.
    if ((relay.session.heardAt ?? 0) > askedAt) return trust();
    if (!doubting) { doubting = true; options.doubted?.(true); askRestingNow(); }
    if (options.shown?.()) ask();
    // Without a sign of life a second look is cheap: it stays inside this computer until something is heard.
    askTimer = setTimeout(lookAtRelay, 500);
    if (document.hidden || Date.now() < lookAt) return;
    lookAt = Date.now() + NEARBY_PAUSES_MS[Math.min(looks++, NEARBY_PAUSES_MS.length - 1)];
    lookNearby = true;
    // An attempt that needs the relay for its introduction gets nowhere now.
    if (busy) upgrade?.abort(); else schedule(0);
  }
  let dueAt = 0;
  const schedule = (ms: number) => {
    clearTimeout(timer);
    dueAt = Date.now() + ms;
    if (!signal.aborted) timer = setTimeout(recover, ms);
  };
  /** A direct connection from which nothing arrives. `relayed`: when the computer answered over the relay during this silence. */
  let silence: { since: number; returned: boolean; relayed?: number; received?: number; movedAt?: number; roundTripMs?: number; timer?: ReturnType<typeof setTimeout> } | undefined;
  const endSilence = () => { clearTimeout(silence?.timer); silence = undefined; };
  /** A count that does not come back must not keep a dead connection: then it goes on without one. */
  const counted = async (carrier: DirectCarrier): ReturnType<DirectCarrier['traffic']> => {
    let late: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([carrier.traffic(), new Promise<object>(resolve => { late = setTimeout(resolve, LOOK_MS, {}); })]); }
    catch { return {}; } finally { clearTimeout(late); }
  };
  /**
   * Ends a silent direct connection once its time is over. Whatever still comes in gives it new time: on a slow connection the answer
   * waits behind a large screen or a large paste. And it has the time of two round trips, which are long when others use the same line.
   */
  const limitSilence = () => {
    const during = silence, carrier = line;
    if (!during || !carrier) return;
    clearTimeout(during.timer);
    const lastAt = Math.max(carrier.heardAt, during.movedAt ?? 0), heard = lastAt > during.since + STALE_MS ? lastAt : 0, max = Math.max(during.since, heard) + INTERRUPTED_MAX_MS;
    const wait = Math.max(INTERRUPTED_WITH_RELAY_MS, 2 * (during.roundTripMs ?? 0));
    const left = Math.min(max, relay && during.relayed !== undefined ? Math.max(during.relayed, heard) + wait : max) - Date.now();
    if (left <= 0) { direct?.close(); return; }
    during.timer = setTimeout(async () => {
      const { received, roundTripMs } = await counted(carrier);
      if (silence !== during) return;
      // A count that failed says nothing: neither that something came in, nor what to compare the next one with.
      if (received !== undefined) {
        if (during.received !== undefined && received !== during.received) during.movedAt = Date.now();
        Object.assign(during, { received, roundTripMs });
      }
      limitSilence();
    }, Math.min(left, LOOK_MS));
  };
  const reachedOverRelay = (during: typeof silence) => {
    if (!silence || silence !== during) return;
    silence.relayed = Date.now();
    limitSilence();
  };
  const interrupt = (session: BrowserSession, returned = false) => {
    if (direct !== session || signal.aborted) return;
    if (silence) {
      if (silence.returned) { silence.returned = false; options.interrupted?.(true); }
      return;
    }
    const started = silence = { since: Date.now(), returned };
    options.interrupted?.(true, returned);
    limitSilence();
    const answered = relay?.session.ping();
    answered?.then(() => reachedOverRelay(started), () => undefined);
    // Only an answer proves that it is alive: the browser's own state can say so before anything arrives.
    const proof = session.ping();
    if (answered) race({ at: started.since, link: relay!, carrier: line }, answered, proof);
    proof.then(() => {
      if (direct !== session || silence !== started) return;
      endSilence();
      options.interrupted?.(false);
    }, () => undefined);
  };
  type Watch = { timer?: ReturnType<typeof setTimeout> };
  let still: Watch | undefined;
  const endStill = () => { clearTimeout(still?.timer); still = undefined; };
  /**
   * A terminal waits for the answer to typed input, or does not any more. The browser may still call a dead connection alive, so it is
   * asked. But not while something comes in on it: then the answer only waits its turn. A browser that does not count this asks nothing.
   */
  const unanswered = (waits: boolean) => {
    if (!waits) return endStill();
    const session = direct, carrier = line;
    // A question that is already out counts for every terminal of this computer.
    if (still || silence || !session || !carrier || signal.aborted) return;
    const watch: Watch = still = {};
    let before: number | undefined, movedAt = Date.now();
    const look = async () => {
      const { received } = await counted(carrier);
      if (still !== watch) return;
      if (received === undefined || direct !== session) return endStill();
      if (received !== before) { before = received; movedAt = Date.now(); }
      if (Date.now() - movedAt >= STILL_MS) { endStill(); interrupt(session); } else watch.timer = setTimeout(look, LOOK_MS);
    };
    void look();
  };
  /** Set while the relay has not answered since the page came back. */
  let relayProof: object | undefined;
  let away = false, provedAt = -Infinity;
  /**
   * A page that was away hears seconds late that its connection is dead. So each connection counts as unproven until it answers a
   * question asked now: an older answer may have waited for the page.
   */
  const prove = () => {
    // A phone reports one return in two events.
    if (!away && Date.now() - provedAt < STALE_MS) return;
    away = false; provedAt = Date.now();
    const link = relay;
    if (link) {
      const proof = relayProof = {};
      if (!direct) options.interrupted?.(true, true);
      link.session.ping().then(() => {
        if (relayProof !== proof) return;
        relayProof = undefined;
        if (!direct) options.interrupted?.(false);
      }, () => undefined);
    }
    racing = undefined;
    if (direct) { endSilence(); interrupt(direct, true); }
    if (resting) {
      const { session, carrier, emptied } = resting;
      const mine: Resting = resting = { session, carrier, movedAt: Date.now(), answers: 0, ready: false, emptied };
      askResting(mine); lookAtResting(mine);
    }
    // Whatever was asked before the page was away proves nothing.
    endQuestion();
    if (options.shown?.()) ask(false);
  };
  const limitPreparation = () => {
    const alone = preparing;
    if (alone) setTimeout(() => { if (preparing === alone && !relay) alone.close(); }, PREPARE_ALONE_MS);
  };
  /** Both ways were asked at the same moment, and nothing has come in since. */
  interface Question { at: number; link: DeviceConnection; carrier?: DirectCarrier; received?: number; timer?: ReturnType<typeof setTimeout> }
  let question: Question | undefined, askLater: ReturnType<typeof setTimeout> | undefined;
  /** A dial beside the old relay connection is on its way. Should the old one end meanwhile, this dial replaces it. */
  let beside = false;
  let besideAt = 0, needlessMs = BESIDE_NEEDLESS_MS;
  const endQuestion = () => { clearTimeout(question?.timer); question = undefined; };
  /** The direct connection of the question has brought something since, be it a single byte. */
  const directHeard = async ({ at, carrier, received }: Question) => {
    if (!carrier) return false;
    const now = (await counted(carrier)).received;
    return carrier.heardAt > at || (now !== undefined && received !== undefined && now !== received);
  };
  /**
   * Whether anything has come in since the question. Over the relay only whole messages can be seen, but also those of this page, which come
   * back from there: a computer that sleeps, or an upload that the question waits behind, does not make the connection to the relay a dead one.
   */
  const heardSince = async (asked: Question) => {
    const relayHeard = () => Math.max(asked.link.session.heardAt ?? 0, asked.link.lineHeardAt?.() ?? 0) > asked.at;
    return relayHeard() || await directHeard(asked) || relayHeard();
  };
  /** `ping`: false if both were asked just now. */
  const ask = (ping = true) => {
    if (question || beside || !relay || relay.local || signal.aborted || document.hidden) return;
    clearTimeout(askLater);
    const early = besideAt - BESIDE_AFTER_MS - Date.now();
    // In the pause after a needless dial. An answer to a question from now would say nothing about the time after it.
    if (early > 0) {
      askLater = setTimeout(ask, early);
      if (ping && direct) race({ at: Date.now(), link: relay, carrier: line }, relay.session.ping(), direct.ping());
      return;
    }
    const mine: Question = question = { at: Date.now(), link: relay, ...(direct && { carrier: line }) };
    if (mine.carrier) void counted(mine.carrier).then(({ received }) => { mine.received = received; });
    if (ping) {
      const answered = relay.session.ping(), proof = direct?.ping();
      answered.catch(() => undefined);
      if (proof) race(mine, answered, proof);
    }
    dialLater(mine, BESIDE_AFTER_MS, BESIDE_AGAIN_MS);
  };
  let racing: Question | undefined;
  /** Both ways are asked. When the relay has `answered` and the direct one, without its `proof`, still brings nothing after that, not even a byte, it steps aside. */
  function race(asked: Question, answered: Promise<unknown>, proof: Promise<unknown>) {
    const session = direct, { carrier, link } = asked;
    if (racing || !session || !carrier) return; // the first question decides
    const mine = racing = { ...asked }, end = () => { if (racing === mine) racing = undefined; };
    proof.then(end, () => undefined);
    const over = () => racing !== mine || direct !== session || relay !== link || signal.aborted || document.hidden;
    void (async () => {
      mine.received = (await counted(carrier)).received;
      await answered;
      const { roundTripMs = 0 } = await counted(carrier), wait = Math.max(LEAD_MS, 2 * roundTripMs), due = Date.now() + wait;
      await new Promise(resolve => { setTimeout(resolve, wait); });
      // Timers stand still while the device sleeps: then the time proves nothing.
      if (over() || Date.now() - due > STALE_MS || mine.received === undefined || await directHeard(mine) || over() || !options.stepsAside?.()) return;
      stepAside(session, carrier, mine.at);
    })().catch(() => undefined).finally(end);
  }
  const stepAside = (session: BrowserSession, carrier: DirectCarrier, askedAt: number) => {
    answersWanted = Date.now() - backAt < TRUSTED_AGAIN_MS ? Math.min(REST_MOST_ANSWERS, 2 * answersWanted) : REST_ANSWERS;
    direct = line = undefined; endSilence();
    const mine: Resting = resting = { session, carrier, movedAt: askedAt, answers: 0, ready: false };
    for (const [close, over] of [...sockets]) if (over === session) close();
    options.changed(pathOf(relay!));
    askResting(mine, askedAt); lookAtResting(mine);
  };
  const endRest = () => { clearTimeout(resting?.timer); clearTimeout(resting?.look); resting = undefined; };
  const askResting = (mine: Resting, askedAt = Date.now()) => {
    if (resting !== mine || document.hidden) return;
    const asked = mine.askedAt = askedAt;
    mine.session.ping().then(() => {
      if (resting !== mine) return;
      mine.askedAt = undefined;
      if (!mine.emptied) { mine.emptied = true; options.emptied?.(); }
      mine.answers = Date.now() - asked > REST_LATE_MS ? 0 : mine.answers + 1;
      // Without a relay that answers it is the only way there is.
      if (mine.answers >= answersWanted || !relay || doubting) { mine.ready = true; if (!busy) schedule(0); }
      mine.timer = setTimeout(askResting, REST_ASK_MS, mine);
    }, () => undefined);
  };
  /** The relay has ended or fallen silent: do not wait for the next turn. */
  const askRestingNow = () => { if (resting && resting.askedAt === undefined) { clearTimeout(resting.timer); askResting(resting); } };
  /** It ends when it stays silent for as long as one that carries the terminals may. Only then a new one is dialled. */
  const lookAtResting = (mine: Resting) => {
    mine.look = setTimeout(async () => {
      const { received, roundTripMs = 0 } = await counted(mine.carrier);
      if (resting !== mine || document.hidden) return;
      if (received !== undefined) { if (mine.received !== undefined && received !== mine.received) mine.movedAt = Date.now(); mine.received = received; }
      const since = Math.max(mine.askedAt ?? Infinity, mine.movedAt, mine.carrier.heardAt);
      if (Date.now() - since >= (relay ? Math.max(INTERRUPTED_WITH_RELAY_MS, 2 * roundTripMs) : INTERRUPTED_MAX_MS)) mine.session.close();
      else lookAtResting(mine);
    }, LOOK_MS);
  };
  const dialLater = (mine: Question, ms: number, againMs: number) => {
    const due = Date.now() + ms;
    mine.timer = setTimeout(async () => {
      // Timers stand still while the device sleeps: then the time proves nothing.
      if (Date.now() - due > STALE_MS) { endQuestion(); ask(); return; }
      if (await heardSince(mine) || question !== mine || relay !== mine.link || document.hidden) { if (question === mine) endQuestion(); return; }
      void dialBeside(mine, againMs);
    }, ms);
  };
  const dialBeside = async (mine: Question, againMs: number) => {
    const dialledAt = Date.now();
    beside = true;
    let next: DeviceConnection | undefined;
    try { next = await options.reconnect('relay'); } catch { /* the old one stays */ }
    beside = false;
    if (signal.aborted) { next?.close(); return; }
    if (next && !next.session.unlockState.unlocked) { next.close(); options.locked(); return; }
    if (!relay) {
      endQuestion();
      if (next) { adopt(next, Date.now() - dialledAt); restoreRelay = false; wait(false); if (!direct) options.changed(pathOf(next)); }
      if (!busy) schedule(next ? 0 : Math.max(0, dialAt - Date.now()));
      return;
    }
    // Only slow after all, or gone. A slow line brings a large screen in one piece, seconds after the question.
    if (await heardSince(mine) || question !== mine || relay !== mine.link || signal.aborted) {
      next?.close();
      if (question === mine) endQuestion();
      besideAt = Date.now() + needlessMs; needlessMs = Math.min(BESIDE_MAX_MS, 2 * needlessMs);
      return;
    }
    if (!next) { dialLater(mine, againMs, Math.min(BESIDE_MAX_MS, 2 * againMs)); return; }
    endQuestion();
    takeOver(mine, next, Date.now() - dialledAt);
  };
  const takeOver = (asked: Question, next: DeviceConnection, openedInMs: number) => {
    // Another direct connection may have come since the question. Its silence was never asked about.
    const old = asked.link, silent = asked.carrier && line === asked.carrier ? direct : undefined;
    needlessMs = BESIDE_NEEDLESS_MS;
    upgrade?.abort(); // it was introduced over the old one
    relayProof = undefined;
    adopt(next, openedInMs);
    if (!direct) options.relayReplaced?.();
    else if (silent) {
      // It was asked together with the relay, so its time counts from then.
      const giveUp = async () => {
        const { roundTripMs = 0 } = await counted(asked.carrier!);
        const left = asked.at + Math.max(INTERRUPTED_WITH_RELAY_MS, 2 * roundTripMs) - Date.now();
        if (direct !== silent || await directHeard(asked) || direct !== silent) return;
        if (left > 0) setTimeout(giveUp, left); else silent.close();
      };
      void giveUp();
    }
    old.close();
    options.others?.();
  };
  const adopt = (link: DeviceConnection, openedInMs = 0) => {
    relay = link; lonely = 0;
    trust();
    reachedOverRelay(silence); // the computer has just proved itself over it
    relayOpenedAt = Date.now();
    link.session.onLocked(options.locked);
    link.session.onClose(() => {
      if (relay !== link || signal.aborted) return;
      relay = relayProof = undefined; link.close(); trust();
      const pauseMs = pause.after(Date.now() - relayOpenedAt, !!direct, openedInMs);
      dialAt = Date.now() + pauseMs;
      restoreRelay = true; retryMs = 1000;
      if (!direct) options.changed('Reconnecting');
      askRestingNow();
      limitPreparation();
      schedule(pauseMs);
      if (!direct && pauseMs >= TOLD_FROM_MS) wait('long');
    });
  };
  /** The terminals change to a direct connection that has proved itself. */
  const goDirect = async (next: BrowserSession, carrier: DirectCarrier, ended: () => boolean) => {
    if (options.prepare) {
      preparing = next;
      if (!relay) limitPreparation();
      try { await options.prepare(pairId => socketOver(next, pairId)); } catch (error) { next.close(); throw error; } finally { preparing = undefined; }
    }
    const change = () => {
      if (ended()) return;
      if (!next.unlockState.unlocked || signal.aborted) { next.close(); return; }
      const again = resting?.session === next;
      if (again) { endRest(); backAt = Date.now(); }
      direct = next; line = carrier; hostOnly = true;
      wait(false);
      trust();
      if (!again) next.onLocked(options.locked);
      for (const [close, session] of [...sockets]) if (session !== next) close();
      options.changed('Direct connection');
      carrier.onInterrupted(() => interrupt(next));
    };
    if (options.handover) await options.handover(change, () => !ended() && !signal.aborted && next.unlockState.unlocked, () => doubting); else change();
    if (direct !== next) { next.close(); if (signal.aborted) return; throw new Error('Direct connection ended before use'); }
  };
  async function recover() {
    // A hidden page does not dial; visibilitychange resumes it.
    if (busy || signal.aborted || document.hidden || (!relay && beside)) return;
    busy = true;
    let dialing = false;
    try {
      if (resting?.ready) {
        const { session, carrier } = resting;
        await goDirect(session, carrier, () => resting?.session !== session);
      }
      if (!relay) {
        dialing = true;
        restoreRelay = false;
        wait(false);
        const dialledAt = Date.now();
        const link = await options.reconnect(direct ? 'relay' : 'any');
        if (signal.aborted) { link.close(); return; }
        if (!link.session.unlockState.unlocked) { link.close(); options.locked(); return; }
        adopt(link, Date.now() - dialledAt);
        dialing = false;
        if (!direct) options.changed(pathOf(link));
      }
      if (!direct && !resting && relay && !relay.local) {
        const source = relay;
        const near = lookNearby ? options.nearby?.(signal) : undefined;
        lookNearby = false;
        let carrier: DirectCarrier;
        if (near) carrier = await near;
        else {
          const local = hostOnly;
          hostOnly = !local;
          upgrade = new AbortController();
          try { carrier = await openDirectCarrier(source.session, AbortSignal.any([signal, upgrade.signal]), local); }
          finally { upgrade = undefined; } // it stands on its own now
        }
        const next = await source.authenticate(carrier);
        if (near) options.nearbyStands?.();
        if (!next.unlockState.unlocked || signal.aborted) { next.close(); return; }
        // The relay still works, so the input on it arrives first: closing it at once could lose some, and newer input could overtake it.
        let ended = false;
        next.onClose(() => {
          ended = true;
          if (resting?.session === next && !signal.aborted) { if (!resting.emptied) options.emptied?.(); endRest(); schedule(1000); return; }
          if (direct !== next || signal.aborted) return;
          direct = undefined; endSilence();
          options.changed(relay ? pathOf(relay) : 'Reconnecting');
          if (relayProof) options.interrupted?.(true, true);
          // The relay was only the reserve until now: does it still reach the computer?
          else if (relay && !relay.local && options.nearby) { asked(); relay.session.ping().catch(() => undefined); }
          schedule(1000);
        });
        await goDirect(next, carrier, () => ended);
      }
      retryMs = 1000;
    } catch (error) {
      if (!signal.aborted && !direct && !relay && error instanceof RelayAuthorizationError) { options.unavailable(); return; }
      retryMs = Math.min(relay ? 60_000 : 10_000, 2 * retryMs);
      if (dialing) lonely++;
    } finally {
      busy = false;
      if (!relay || (!direct && !relay.local)) schedule(resting?.ready ? 0 : lookNearby && !resting ? 0 : restoreRelay ? Math.max(0, dialAt - Date.now()) : !relay && webSilent() && lonely >= LONELY_TRIES ? LONELY_PAUSE_MS : retryMs);
    }
  }
  /** What waited only because of the outage goes on now. */
  const goOn = () => {
    if (relay) return;
    dialAt = lonely = 0; retryMs = 1000;
    if (!busy) schedule(0);
  };
  /** Somebody types into one of its terminals, opens one or presses the button: do not let them wait for the whole pause. */
  const hurry = () => {
    if (relay || direct || !restoreRelay || signal.aborted || document.hidden) return;
    const at = pause.hurry(dialAt);
    if (at !== null) { dialAt = at; if (!busy) schedule(Math.max(0, at - Date.now())); }
    if (waiting) wait('asked');
  };
  const wake = () => {
    if (document.hidden) away = true;
    if (document.hidden || signal.aborted) return;
    if (Date.now() >= unlockUntil) { options.locked(); return; }
    // Resuming keeps the pause of a computer that nobody looks at; it only cuts short an idle wait while connected.
    // Without internet there is no relay to spare, and the computer may be near again.
    if (!relay && webSilent()) goOn();
    else schedule(relay ? 0 : Math.max(0, dueAt - Date.now()));
    if (away && options.shown?.()) hurry();
    prove();
  };
  const socketOver = (session: BrowserSession, pairId: string): WebSocketLike => {
    let inner: SessionSocket | undefined, line: Pick<SessionSocket, 'send'> | undefined;
    let state = 0;
    const finish = () => { if (state === 3) return; state = 3; sockets.delete(finish); inner?.close(); socket.onclose?.({}); };
    const socket: WebSocketLike = { get readyState() { return state; }, onclose: null, onmessage: null, onopen: null, onerror: null,
      close: finish, send(data) {
        if (!line || state !== 1) throw new Error('Terminal socket closed');
        void line.send(data).catch(finish);
        if (session === relay?.session) asked();
      } };
    sockets.set(finish, session);
    const usable = (over: Pick<SessionSocket, 'send'>) => {
      line = over;
      if (state !== 0) return;
      state = 1; socket.onopen?.({});
    };
    // The handshake of the terminal goes right behind the question, without the trip for the answer. It alone proves the connection.
    void session.openSocket(pairId, asked => { queueMicrotask(() => usable(asked)); }).then(open => {
      if (state === 3) { open.close(); return; }
      inner = open; open.onClose(finish); open.onMessage(data => socket.onmessage?.({ data }));
      if (sockets.has(finish)) usable(open);
    }).catch(finish);
    return socket;
  };
  const stopBack = onWebBack(goOn);
  adopt(initial);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  document.addEventListener('visibilitychange', wake);
  signal.addEventListener('abort', () => {
    stopBack();
    endQuestion(); clearTimeout(askLater); clearTimeout(timer); clearTimeout(unlockTimer); clearTimeout(askTimer); endStill(); endSilence(); resting?.session.close(); endRest(); window.removeEventListener('online', wake); window.removeEventListener('pageshow', wake);
    document.removeEventListener('visibilitychange', wake); direct?.close(); relay?.close();
  }, { once: true });
  schedule(0);
  return {
    hurry,
    unanswered,
    /** Typed input gets no answer. Asks over both ways; the new connection comes only if neither brings anything. */
    unheard: () => ask(),
    /** Another computer's old connection to the relay was dead. */
    suspect() { setTimeout(ask, Math.random() * OTHERS_WITHIN_MS); },
    /** True while an authenticated session (direct or relayed) is open. */
    get open() { try { current(); return true; } catch { return false; } },
    /** The session that carries what is asked now. */
    get over() { return direct ?? relay?.session; },
    /** When something proven last came from this very computer, over either connection. */
    get heardAt() { return Math.max(direct?.heardAt ?? 0, relay?.session.heardAt ?? 0); },
    /** The bridge's current signed roster bundle, over the open session: no hosted request. */
    fetchRoster() { return current().fetchRoster(); },
    async request(path: string, packet: unknown, requestSignal?: AbortSignal) {
      if (path !== '/api/security/events' && path !== '/api/security/envelope') throw new Error('Unknown workspace route');
      const answer = current().rpc(path.endsWith('/events') ? 'events' : 'envelope', packet, requestSignal);
      // The news wait at the computer until there are some.
      if (!path.endsWith('/events')) asked();
      const result = await answer;
      if (result.status !== 200) throw new Error('Encrypted workspace request refused');
      return result.body;
    },
    async enrollment(packet: EnrollmentRequest, requestSignal: AbortSignal) {
      const session = packet.op === 'approve' && approval?.id === packet.challengeId ? approval.session : current();
      if (packet.op === 'approve' || packet.op === 'cancel') approval = undefined;
      if (!session.unlockState.unlocked) throw new ConnectionProblem('Unlock the workspace to manage devices.');
      if (packet.op === 'create') {
        // Older bridges reject an unknown RPC path at the framing layer.
        const probe = await session.rpc('envelope', ENROLLMENT_CAPABILITY_REQUEST, requestSignal);
        if (probe.status !== 200 || (probe.body as { enrollment?: number } | undefined)?.enrollment !== 1) {
          throw new ConnectionProblem('Update the workspace writer to invite devices from the dashboard.');
        }
      }
      const reply = await session.rpc('enrollment', packet, requestSignal);
      if (reply.status === 409) throw new ConnectionProblem('This installation already has a different enrollment. Open its original workspace profile or pair a separate browser profile.');
      if (reply.status === 429) throw new ConnectionProblem('The writer has too many recent invitations. Try again later.');
      if (reply.status === 403) throw new ConnectionProblem(packet.op === 'create' ? 'This browser needs invitation permission from the workspace writer.' : 'The writer declined this request. Check the current device request before trying again.');
      if (reply.status !== 200) throw new ConnectionProblem('The writer could not complete this enrollment action.');
      if (packet.op === 'challenge' && reply.body && typeof reply.body === 'object' && 'challengeId' in reply.body && typeof reply.body.challengeId === 'string') {
        approval = { id: reply.body.challengeId, session };
      }
      return reply.body;
    },
    socket(pairId: string): WebSocketLike { return socketOver(current(), pairId); },
  };
}
export type WorkspaceDashboardTransport = ReturnType<typeof workspaceDashboardTransport>;
