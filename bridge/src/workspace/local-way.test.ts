import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { LOCAL_NAME_PREFIX, LocalKnocks, localName, USED_NAME_MS } from './local-way.js';

const newId = () => randomBytes(32).toString('base64url');
const PWD = 'abcdefghijklmnopqrstuvwx', UFRAG = 'uFr+';
function setup() {
  const phone = newId(), laptop = newId();
  const members = new Set([phone, laptop]);
  const clock = { now: 1_000_000 };
  const knocks = new LocalKnocks({ secret: randomBytes(32), members: () => members, now: () => clock.now });
  return { phone, laptop, members, clock, knocks, name: (member = phone, ufrag = UFRAG, pwd = PWD) => localName(knocks.ticket(member), ufrag, pwd) };
}

test('the name a page chooses tells the computer which device knocks, and its ICE password', () => {
  const f = setup();
  assert.deepEqual(f.knocks.read(f.name(), UFRAG), { memberId: f.phone, password: PWD });
  assert.deepEqual(f.knocks.read(f.name(f.laptop), UFRAG), { memberId: f.laptop, password: PWD });
});

test('the name is a valid ICE name, and does not show the member id', () => {
  const f = setup(), name = f.name();
  assert.match(name, /^[A-Za-z0-9+/]{22,256}$/);
  assert.ok(name.startsWith(LOCAL_NAME_PREFIX));
  assert.equal(name.includes(f.phone), false);
  // The longest password a browser may choose still fits, a longer one is refused by the page itself.
  assert.ok(f.name(f.phone, UFRAG, 'a'.repeat(128)).length <= 256);
  assert.throws(() => f.name(f.phone, UFRAG, 'a'.repeat(220)));
});

test('two connections of one device have nothing in common that a stranger could recognise', () => {
  const f = setup(), one = f.name(), two = f.name(f.phone, 'next', 'zyxwvutsrqponmlkjihgfedc');
  const rest = (name: string) => name.slice(LOCAL_NAME_PREFIX.length);
  for (let at = 0; at + 6 <= rest(one).length; at++) assert.equal(rest(two).includes(rest(one).slice(at, at + 6)), false);
});

test('nothing but the exact name for this connection is read', () => {
  const f = setup(), name = f.name();
  assert.equal(f.knocks.read(name, 'other'), null);
  for (let at = LOCAL_NAME_PREFIX.length; at < name.length; at++) {
    const changed = name.slice(0, at) + (name[at] === 'A' ? 'B' : 'A') + name.slice(at + 1);
    assert.equal(f.knocks.read(changed, UFRAG), null, `character ${at}`);
  }
  for (const bad of ['', LOCAL_NAME_PREFIX, name.slice(0, -1), `${name}A`, `ftown+direct+v1/${PWD}`, `${name}\r\na=x`, 'A'.repeat(300)]) {
    assert.equal(f.knocks.read(bad, UFRAG), null, bad);
  }
  assert.throws(() => f.name(f.phone, UFRAG, 'tooshort'));
});

test('a ticket of another computer is not read', () => {
  const f = setup(), other = new LocalKnocks({ secret: randomBytes(32), members: () => f.members });
  assert.equal(f.knocks.read(localName(other.ticket(f.phone), UFRAG, PWD), UFRAG), null);
});

test('a removed device is not read from the moment the computer knows of it, and others stay', () => {
  const f = setup(), name = f.name();
  f.members.delete(f.phone);
  assert.equal(f.knocks.read(name, UFRAG), null);
  assert.equal(f.knocks.read(f.name(f.laptop), UFRAG)?.memberId, f.laptop);
  assert.throws(() => f.knocks.ticket(f.phone));
});

test('the ticket of a device stays the same over a restart with the same secret', () => {
  const secret = randomBytes(32), id = newId(), members = () => new Set([id]);
  assert.deepEqual(new LocalKnocks({ secret, members }).ticket(id), new LocalKnocks({ secret, members }).ticket(id));
  assert.throws(() => new LocalKnocks({ secret: randomBytes(16), members }));
});

test('a name works again until its browser has answered, and not after that', () => {
  const f = setup(), name = f.name();
  // Lost answers: the next check of the same browser carries the same name.
  assert.ok(f.knocks.read(name, UFRAG)); assert.ok(f.knocks.read(name, UFRAG));
  f.knocks.answered(name);
  assert.equal(f.knocks.read(name, UFRAG), null);
  f.clock.now += USED_NAME_MS - 1;
  assert.equal(f.knocks.read(name, UFRAG), null);
  assert.ok(f.knocks.read(f.name(f.phone, 'next'), 'next'));
});
