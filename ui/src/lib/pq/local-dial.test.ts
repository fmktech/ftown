// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { LocalKnocks, localName as computerName } from '../../../../bridge/src/workspace/local-way';
import { forgetLocalWays, LOCAL_WAYS_STORAGE_KEY, localAnswer, localName, localTryText, localWay, parseLocalWay, rememberLocalWay } from './local-dial';

const secret = new Uint8Array(32).fill(7), knocks = new LocalKnocks({ secret, members: () => ['phone'] });
const ticket = knocks.ticket('phone'), fingerprint = Array(32).fill('AB').join(':');
const address = { port: 47001, fingerprint, addresses: ['8.8.8.8', '192.168.1.20', '172.32.0.1', '100.64.0.7', '10.0.0.1', '172.16.0.1', '192.168.2.1'] };
const password = 'abcdefghijklmnopqrstuvwx', offer = `v=0\r\na=ice-ufrag:Ab+/\r\na=ice-pwd:${password}\r\n`;
beforeEach(() => localStorage.clear());

it('gives the computer the name it expects', async () => {
  const name = await localName(ticket, 'Ab+/', password);
  expect(name).toBe(computerName(ticket, 'Ab+/', password));
  expect(knocks.read(name, 'Ab+/')).toEqual({ memberId: 'phone', password });
});

it('tries at most four private or VPN addresses, never a public one', async () => {
  const way = parseLocalWay(address, ticket)!;
  expect(way.addresses).toEqual(['192.168.1.20', '100.64.0.7', '10.0.0.1', '172.16.0.1']);
  expect((await localAnswer(way, offer)).match(/^a=candidate:.*$/gm)).toHaveLength(4);
  expect(parseLocalWay({ ...address, addresses: ['8.8.8.8'] }, ticket)).toBeNull();
});

it('takes nothing that could add lines of its own', () => {
  for (const bad of [{ ...address, port: '1\r\na=x' }, { ...address, fingerprint: `${fingerprint}\r\na=x` }, { ...address, addresses: ['10.0.0.1\r\na=x'] }, null, []])
    expect(parseLocalWay(bad, ticket)).toBeNull();
  for (const bad of [undefined, '', `${ticket}\r\n`, 5]) expect(parseLocalWay(address, bad)).toBeNull();
});

it('remembers what the computer said last, also that there is none, and survives junk', () => {
  const way = parseLocalWay(address, ticket);
  rememberLocalWay('one', way); rememberLocalWay('two', way);
  expect(localWay('one')).toEqual(way);
  rememberLocalWay('one', null);
  expect([localWay('one'), localWay('two')]).toEqual([null, way]);
  for (const junk of ['{', '[]', 'null', '{"one":null}', '{"one":{"ticket":1}}']) { localStorage.setItem(LOCAL_WAYS_STORAGE_KEY, junk); expect(localWay('one')).toBeNull(); }
});

it('leaves nothing behind when the browser is unpaired', () => {
  rememberLocalWay('one', parseLocalWay(address, ticket)); expect(localStorage.length).toBe(1);
  forgetLocalWays(); expect(localStorage.length).toBe(0); expect(localWay('one')).toBeNull();
});

it('says that a computer is too old for the own network, only where that is known', () => {
  const none = { at: 0, step: 'no-address' } as const;
  expect(localTryText(none, '0.30.142')).toBe('Without internet: this computer needs ftown 0.30.143 for that');
  expect(localTryText(none, '0.30.143')).toMatch(/^Over this network: no address known yet \(/);
  expect(localTryText(none)).toBe('Over this network: no address known yet. The computer needs ftown 0.30.143 or later for that');
  expect(localTryText({ at: 0, step: 'no-answer' }, '0.30.142')).toMatch(/did not answer at its address/);
});
