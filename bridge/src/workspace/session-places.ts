/**
 * A device may hold only a few sessions at this computer. A page that the phone has ended cannot say goodbye, so its sessions keep their
 * places until they time out, and the page the person opens next would be refused. So at the limit the computer asks the sessions of
 * this device, and one that stays silent makes room. One that answers never does.
 */
import { randomBytes } from 'node:crypto';

/** Nothing at all after the question for this long counts as silence. */
const ANSWER_MS = 10_000;
/** A living page gives a sign of life every 30 s, and that one does not wait behind the output that goes down to it. */
const SILENT_MS = 35_000;
/** With more than this ahead of the question, the answer of a living page on a slow line can take longer than ANSWER_MS. */
const MAX_AHEAD_BYTES = 64 * 1024;
/** A slow line; what is still on its way to a page is estimated with it. */
const SLOW_BYTES_PER_MS = 10;
const QUESTION = 'place-';

export const isPlaceAnswer = (id: unknown): boolean => typeof id === 'string' && id.startsWith(QUESTION);

interface Question { id: string; at: number; stop: number; ahead: number }

/** What is known about whether a page is still there. */
export class SignOfLife {
  private heardAt: number;
  private onWay = 0;
  private onWayAt: number;
  private sinceQuestion = 0;
  question: Question | undefined;

  constructor(private readonly now: () => number) { this.heardAt = this.onWayAt = now(); }

  private left(): number {
    const now = this.now();
    this.onWay = Math.max(0, this.onWay - (now - this.onWayAt) * SLOW_BYTES_PER_MS);
    this.onWayAt = now;
    return this.onWay;
  }

  sent(bytes: number): void {
    this.onWay = this.left() + bytes;
    this.sinceQuestion += bytes;
  }

  /** Hearing a page shows that it lives, not that it has received the output; only the answer to a question behind it does. */
  heard(answer?: unknown): void {
    this.heardAt = this.now();
    if (this.question && answer === this.question.id) this.onWay = Math.min(this.left(), this.sinceQuestion);
    this.question = undefined;
  }

  /** `queued`: what has not even left this computer. */
  ask(stop: number, queued: number): string {
    const id = QUESTION + randomBytes(9).toString('base64url');
    this.question = { id, at: this.now(), stop, ahead: Math.max(this.left(), queued) };
    this.sinceQuestion = 0;
    return id;
  }

  /** When it counts as silent if nothing is heard until then. */
  get silentAt(): number {
    if (!this.question) return Infinity;
    const answered = this.question.at + ANSWER_MS;
    return this.question.ahead <= MAX_AHEAD_BYTES ? answered : Math.max(answered, this.heardAt + SILENT_MS);
  }

  get lastHeard(): number { return this.heardAt; }
}

export interface PlaceHolder {
  readonly life: SignOfLife;
  readonly direct: boolean;
  /** Bytes for it that wait in this computer. */
  readonly queued: number;
  ask(id: string): void;
  letGo(): void;
}
export interface PlaceSeeker {
  /** By the monotonic clock: the page itself gives up soon after. */
  readonly until: number;
  /** Still there and still allowed. Asked before anybody is let go for it. */
  usable(): boolean;
  /** Counts as a session of the device from here on. */
  take(): void;
  refuse(): void;
}
interface Round { at: number; again: boolean; seekers: PlaceSeeker[]; busy: boolean; cancel?: () => void }

export class SessionPlaces {
  private readonly rounds = new Map<string, Round>();

  constructor(private readonly options: {
    limit: number;
    /** The open sessions of a device. */
    of(memberId: string): PlaceHolder[];
    now(): number;
    /** How often this computer has stood still. An answer may then wait unread, so silence from before proves nothing. */
    stops(): number;
    schedule(run: () => void, ms: number): () => void;
  }) {}

  private round(memberId: string): Round {
    let round = this.rounds.get(memberId);
    if (!round) this.rounds.set(memberId, round = { at: -Infinity, again: false, seekers: [], busy: false });
    return round;
  }

  /** Takes or refuses, now or later. The result ends the wait of one that has left. */
  seek(memberId: string, seeker: PlaceSeeker): () => void {
    const round = this.round(memberId);
    round.seekers.push(seeker);
    this.seat(memberId, round);
    if (round.seekers.includes(seeker)) { this.begin(memberId, round); this.look(memberId); }
    return () => {
      const at = round.seekers.indexOf(seeker);
      if (at < 0) return;
      round.seekers.splice(at, 1);
      this.look(memberId);
    };
  }

  /** Room for one more direct connection: lets a silent one go, or asks, so that a later attempt finds room. */
  freeDirect(memberId: string): boolean {
    const silent = this.silent(memberId, true);
    if (!silent) { this.begin(memberId, this.round(memberId)); return false; }
    silent.letGo();
    return true;
  }

  /** Something was heard from a session of this device, or one has ended. */
  changed(memberId: string): void {
    const round = this.rounds.get(memberId);
    if (!round || round.busy) return;
    if (!round.seekers.length && !this.options.of(memberId).length) { this.rounds.delete(memberId); return; }
    this.look(memberId);
  }

  close(): void {
    for (const round of this.rounds.values()) { round.cancel?.(); round.seekers = []; }
    this.rounds.clear();
  }

  private silent(memberId: string, direct = false): PlaceHolder | undefined {
    const now = this.options.now(), stop = this.options.stops();
    return this.options.of(memberId)
      .filter(holder => (!direct || holder.direct) && holder.life.question?.stop === stop && holder.life.silentAt <= now)
      .sort((a, b) => a.life.lastHeard - b.life.lastHeard)[0];
  }

  private ask(memberId: string, round: Round): void {
    const stop = this.options.stops();
    round.at = this.options.now();
    round.busy = true;
    // One that has not answered an earlier question is not asked again: its silence goes on.
    for (const holder of this.options.of(memberId)) if (holder.life.question?.stop !== stop) holder.ask(holder.life.ask(stop, holder.queued));
    round.busy = false;
  }

  private begin(memberId: string, round: Round): void {
    const running = this.options.now() - round.at < ANSWER_MS && this.options.of(memberId).some(holder => holder.life.question);
    if (running) return;
    round.again = false;
    this.ask(memberId, round);
  }

  /** Gives places without waiting: free ones first, then those of silent sessions, one for each seeker. */
  private seat(memberId: string, round: Round): void {
    round.busy = true;
    for (let seeker; (seeker = round.seekers[0]);) {
      if (!seeker.usable()) { round.seekers.shift(); seeker.refuse(); continue; }
      if (this.options.of(memberId).length >= this.options.limit) {
        const silent = this.silent(memberId);
        if (!silent) break;
        silent.letGo();
      }
      round.seekers.shift();
      seeker.take();
    }
    round.busy = false;
  }

  private refuse(round: Round, which: (seeker: PlaceSeeker) => boolean): void {
    const refused = round.seekers.filter(which);
    round.seekers = round.seekers.filter(seeker => !refused.includes(seeker));
    for (const seeker of refused) seeker.refuse();
  }

  private look(memberId: string): void {
    const round = this.rounds.get(memberId);
    if (!round || round.busy) return;
    round.cancel?.();
    round.cancel = undefined;
    this.seat(memberId, round);
    if (!round.seekers.length) return;
    const open = () => this.options.of(memberId).filter(holder => holder.life.question);
    if (open().some(holder => holder.life.question!.stop !== this.options.stops())) {
      // This computer stood still meanwhile. Once more; a computer that keeps standing still lets nobody go.
      if (round.again) return this.refuse(round, () => true);
      round.again = true;
      this.ask(memberId, round);
    }
    const now = this.options.now(), waiting = open();
    // All have answered: they live, and there is no room.
    this.refuse(round, seeker => !waiting.length || seeker.until <= now);
    if (!round.seekers.length) return;
    const next = Math.min(...waiting.map(holder => holder.life.silentAt), ...round.seekers.map(seeker => seeker.until));
    round.cancel = this.options.schedule(() => this.look(memberId), Math.max(1, Math.ceil(next - now)));
  }
}
