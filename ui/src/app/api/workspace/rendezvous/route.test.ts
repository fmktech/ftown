import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { POST } from './route';

const id = () => randomBytes(32).toString('base64url');
const offer = () => ({ type: 'offer', from: id(), to: id(), id: id(), expiresAt: Date.now() + 15_000,
  sealed: randomBytes(7000).toString('base64url') });
const post = (body: object) => POST(new Request('https://broker.example/api/workspace/rendezvous', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

test('the public endpoint admits only bounded, addressed signaling before checking credentials', async () => {
  const frame = offer();
  const inputs: [object, number][] = [
    [{ type: 'signal', frame }, 401],
    [{ type: 'application', frame }, 400],
    [{ type: 'signal', frame: { ...frame, type: 'terminal' } }, 400],
    [{ type: 'signal', frame: { ...frame, projectName: 'synthetic-private-label' } }, 400],
    [{ type: 'signal', frame: { ...frame, sealed: 'v=0\r\na=candidate:1 1 UDP 1 192.0.2.13 12345 typ host\r\n' } }, 400],
    [{ type: 'signal', frame: { ...frame, sealed: 'a'.repeat(38_000) } }, 413],
    [{ type: 'poll', kind: 'answer', received: [], namespace: id() }, 400],
  ];
  for (const [input, status] of inputs) {
    const response = await post(input);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: status === 401 ? 'unauthorized' : 'invalid_request' });
  }
});
