import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { POST } from './route';

const id = () => randomBytes(32).toString('base64url');

test('the remote invitation broker accepts only slot credentials and addressed offer/answer frames', async () => {
  const key = id(), slot = id(), writer = id(), applicant = id();
  const opening = { type: 'open', key, writer, applicant, digest: id(), expiresAt: Date.now() + 60_000 };
  const offer = { type: 'offer', from: applicant, to: writer, id: slot, expiresAt: Date.now() + 20_000,
    sealed: randomBytes(7000).toString('base64url') };
  const publish = { type: 'offer', key, slot, frame: offer };
  for (const body of [
    { ...opening, enrollmentSecret: id() },
    { ...opening, expiresAt: Date.now() + 3600_000 },
    { ...publish, frame: { ...offer, id: id() } },
    { ...publish, frame: { ...offer, type: 'answer' } },
    { ...publish, frame: { ...offer, sealed: 'v=0\r\nPlaintext SDP' } },
    { type: 'receipt', key, slot, sealed: offer.sealed },
  ]) {
    const response = await POST(new Request('https://broker.example/api/workspace/rendezvous/invite', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_request' });
  }
});
