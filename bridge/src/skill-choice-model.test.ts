import { test } from 'node:test';
import { allowedFor, allowedOf, chosenReach, knownReach, oldChoice, sameAllowed, withLater, type Reach } from './skill-reach.js';
import { decide, isFor, joinCounters, joinVersions, keptSettings, nextCounters } from './skill-versions.js';
// A model of the rule "two choices made apart are never joined". T: the choice(s) a replica holds; K: all choices it knew of. Which side holds is
// worked out from these alone and compared with decide()/joinVersions()/keptSettings(). `N`: a computer that nobody who chooses knows of (N14).
type V = any; const none = { harnesses: [], accounts: {} } as V, all = { harnesses: 'all', accounts: {} } as V, cl = (a: string) => ({ harnesses: ['claude'], accounts: { claude: [a] } }) as V;
const VAL = [none, all, cl('w'), cl('p')], IDS = ['A', 'B', 'C', 'N'], RUNS = +(process.env.SKILL_MODEL_RUNS ?? 3000), SEED = +(process.env.SKILL_MODEL_SEED ?? 1);
interface Rep { id: string; v: V; T: Set<string>; K: Set<string>; log: string }
const gives = (v: V, id: string) => !isFor(v, id) ? null : knownReach(v) ? allowedFor(v.reach, id) : allowedOf(v);
const whole = (v: V) => JSON.stringify(['later', ...IDS].map(id => { const g = id === 'later' ? (v.computers === 'all' ? knownReach(v)?.rest ?? allowedOf(v) : null) : gives(v, id); return g && [g.harnesses, g.accounts.claude ?? (g.harnesses === 'all' ? 'all' : null)]; }));
const sub = (a: Set<string>, b: Set<string>) => [...a].every(x => b.has(x));
test('two choices made apart are never joined, and who holds is worked out twice', t => {
  const bad: string[] = [], c: Record<string, number> = {}; const n = (k: string) => { c[k] = (c[k] ?? 0) + 1; };
  for (let s = SEED; s < SEED + RUNS; s++) {
    let a = s * 7919 >>> 0; const r = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ a >>> 15, a | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }, p = (m: number) => Math.floor(r() * m);
    const v1: V = { name: 'pdf', state: 'shared', version: { 'A.1': 1 }, edited: { 'A.1': 1 }, start: { 'A.1': 1 }, chosen: { 'A.1': 1 }, hash: 'h0', content: 'h0', computers: 'all', former: [], harnesses: 'all', accounts: 'all', by: 'A', at: 1, scripts: [] };
    const reps: Rep[] = IDS.map(id => ({ id, v: v1, T: new Set(['0']), K: new Set(['0']), log: '' })), hist: string[] = []; let e = 0, dead = false;
    const report = (kind: string, text: string) => { bad.push(`${kind} seed ${s}: ${text}: ${hist.join('; ')}`); dead = true; };
    for (let step = 0; step < 5 + p(9) && !dead; step++) {
      const i = p(4), me = reps[i], key = `${me.id}.1`, at = step + 2;
      if (r() < .4 && me.id !== 'N') {
        const version = nextCounters(key, me.v.version), num = { key, n: version[key] }, from: Reach | V = knownReach(me.v) ?? allowedOf(me.v), k = p(6), v = VAL[p(4)], x = IDS[p(3)];
        const list = r() < .15 ? ['A', 'B', 'C', 'N'].filter(id => id === me.id || r() < .7) : me.v.computers;
        const places = ['A', 'B', 'C'].filter(id => list === 'all' || list.includes(id)).map(id => [id]);
        let next: V;
        if (k === 0 && v !== none) next = { harnesses: v.harnesses, accounts: v.accounts.claude ?? 'all', reach: undefined };
        else { const wish = k < 3 ? { on: [{ for: [x], choice: r() < .2 ? null : v }] } : k < 5 ? withLater(from, { later: v, on: [] }, places) : { rest: v, on: [] }; const reach = chosenReach(from, wish as V, list, num); next = { ...oldChoice(reach), reach }; }
        const nv = { ...me.v, ...next, computers: list, version, by: me.id, at };
        if (whole(nv) === whole(me.v)) continue;
        const tag = `${me.id}${++e}`; reps[i] = { ...me, v: { ...nv, chosen: { [key]: version[key] } }, T: new Set([tag]), K: new Set([...me.K, tag]) }; hist.push(`${tag}=${whole(nv)}`); n('choices'); continue;
      }
      if (r() < .3) { const version = nextCounters(key, me.v.version); if (!isFor(me.v, me.id)) continue; reps[i] = { ...me, v: { ...me.v, version, edited: version, hash: `h${s}${step}`, by: me.id, at, chosen: me.v.chosen } }; hist.push(`${me.id} edits`); n('edits'); continue; }
      const j = (i + 1 + p(3)) % 4, o = reps[j]; if (!isFor(me.v, o.id) || !isFor(o.v, me.id) || !isFor(me.v, me.id) || !isFor(o.v, o.id)) { n('offlist'); continue; }
      const d = decide(me.v, o.v, me.id, o.id), back = decide(o.v, me.v, o.id, me.id), line = `${me.id}+${o.id} ${d}`;
      const flip: V = { take: 'behind', behind: 'take' }; if ((flip[d] ?? d) !== back) { report('ASYM', `${line}/${back}`); break; }
      const same = [...me.T].some(x => o.T.has(x)) && whole(me.v) === whole(o.v), mine = sub(o.T, me.K), theirs = sub(me.T, o.K), eq = whole(me.v) === whole(o.v);
      const holds = same || mine === theirs ? null : mine ? me : o, other = holds === me ? o : me;
      const g = holds && gives(other.v, other.id), later = holds && knownReach(holds.v), n14 = !!holds && !eq && !!later?.later && !later.on.some(q => q.for.includes(other.id)) && !sameAllowed(g, later.rest);
      const files = (() => { const has = (x: Rep, y: Rep) => Object.entries(y.v.edited).every(([k, m]) => (x.v.version[k] ?? 0) >= +(m as number)); return me.v.hash !== o.v.hash && !has(me, o) && !has(o, me); })();
      const ask = files || (!same && !eq && (!holds || n14));
      if (n14) n('n14');
      if (ask !== (d === 'conflict')) { report(ask ? 'UNASKED' : 'NEEDLESS', `${line} files ${files} n14 ${n14} T ${[...me.T]}/${[...o.T]} K ${[...me.K]}/${[...o.K]} ${JSON.stringify([me.v.chosen, me.v.version, o.v.chosen, o.v.version])}`); break; }
      if (d === 'same' || d === 'none') continue;
      if (d === 'conflict') { n('asks'); if (r() < .5) continue;
        const keep = r() < .5 ? me : o, lose = keep === me ? o : me, k = keptSettings({ version: keep.v, id: keep.id }, [{ version: lose.v, id: lose.id }]), version = nextCounters(key, joinCounters(me.v.version, o.v.version));
        const result = { ...keep.v, ...k.settings, version, by: me.id, at, edited: version, chosen: k.answers ? { [key]: version[key] } : k.settings.chosen };
        const want = !same && !eq && holds && !n14 ? holds : keep;
        if (whole(result) !== whole(want.v)) { report('ANSWER', `${line} keep ${keep.id} is ${whole(result)} wants ${whole(want.v)}`); break; }
        const T = k.answers ? new Set([`${me.id}${++e}!`]) : same || eq ? new Set([...me.T, ...o.T]) : new Set(want.T), K = new Set([...me.K, ...o.K, ...T]); reps[i] = { ...me, v: result, T, K }; hist.push(`${line}, kept ${keep.id}`); n('answers'); continue; }
      const result = d === 'take' ? o.v : d === 'behind' ? me.v : joinVersions(me.v, o.v), want = holds ?? me;
      if (whole(result) !== whole(want.v)) { report('WRONG', `${line} is ${whole(result)} wants ${whole(want.v)}`); break; }
      if (d === 'join' && whole(joinVersions(o.v, me.v)) !== whole(result)) { report('JOINASYM', line); break; }
      n(d); const T = holds ? (eq ? new Set([...holds.T]) : holds.T) : new Set([...me.T, ...o.T]), K = new Set([...me.K, ...o.K]), at2 = d === 'behind' ? j : i; hist.push(line);
      reps[at2] = { ...reps[at2], v: result, T: new Set(T), K };
    }
  }
  const kinds: Record<string, number> = {}; for (const b of bad) { const k = b.split(' ')[0]; kinds[k] = (kinds[k] ?? 0) + 1; }
  t.diagnostic(`${JSON.stringify(c)} ${JSON.stringify(kinds)}`); for (const k of Object.keys(kinds)) for (const b of bad.filter(x => x.startsWith(k + ' ')).sort((x, y) => x.length - y.length).slice(0, 2)) t.diagnostic(b);
  if (bad.length) throw new Error(`${bad.length} bad`);
});
