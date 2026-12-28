import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { RelayLineWatch, watchedWebSocket } from '../relay-line-watch.js';
import { dropWaitingSockets, patientSockets, type RelaySocketClass } from './patient-socket.js';
import { waitUntil } from '../../wait-until.test.js';

/** The computer's own socket class. */
const dialer = (t: { after(fn: () => void): void }) => {
  const watch = new RelayLineWatch({ startOver() {}, tryNow() {} }); t.after(() => watch.stop());
  return watchedWebSocket(watch) as unknown as RelaySocketClass;
};

test('a socket that never opens is given up without an error that nobody hears', async t => {
  const held = new Set<Socket>();
  const silent = createServer(socket => { held.add(socket); socket.resume(); socket.on('error', () => {}); socket.on('close', () => held.delete(socket)); });
  await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of held) socket.destroy(); silent.close(); });
  const base = dialer(t), Patient = patientSockets(base), url = `ws://127.0.0.1:${(silent.address() as { port: number }).port}`;
  const first = new Patient(url); await waitUntil(() => held.size === 1);
  first.close(); // the library's 5 s are over
  const second = new Patient(url); second.close();
  assert.equal(held.size, 1, 'the next try waits for the same one');
  dropWaitingSockets(base); await waitUntil(() => held.size === 0);
});

test('the next try takes the socket over, and data goes both ways on it', async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' }); let connections = 0;
  await new Promise<void>(resolve => server.once('listening', resolve)); t.after(() => { for (const client of server.clients) client.terminate(); server.close(); });
  server.on('connection', socket => { connections++; socket.on('message', data => socket.send(`heard ${data}`)); });
  const Patient = patientSockets(dialer(t)), url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  new Patient(url).close();
  const next = new Patient(url), heard: unknown[] = []; let closed = 0;
  next.onmessage = event => heard.push(event.data); next.onclose = () => { closed++; };
  await new Promise<void>(resolve => { next.onopen = () => resolve(); });
  next.send('one'); await waitUntil(() => heard.length === 1);
  assert.deepEqual([heard, connections, next.readyState], [['heard one'], 1, 1]);
  next.close(); await waitUntil(() => closed === 1); assert.equal(next.readyState, 3);
});

test('nobody listens there: told at once', async t => {
  const Patient = patientSockets(dialer(t)), socket = new Patient('ws://127.0.0.1:1');
  await new Promise<void>(resolve => { socket.onclose = () => resolve(); });
  assert.equal(socket.readyState, 3);
});
