// Shared by tests in which node-datachannel makes a WebRTC offer.
import assert from 'node:assert/strict';
import { initLogger, type PeerConnection } from 'node-datachannel';

// libdatachannel 0.24.6 (node-datachannel 0.33.7) breaks about one connection in 10,000 on a busy machine: the first message of the DTLS
// handshake can arrive before the offering side has set its MTU (paullouisageneau/libdatachannel#1657, fixed in 0.24.7). To be removed
// with a node-datachannel that contains the fix.
export const LIBRARY_FAULT = 'Handshake failed: fatal I/O error';
let faults = 0;
/** What the library last complained of, for the report of a failure that nobody expected. */
const complaints: string[] = [];
/** Needed once in a file whose connections run in its own process. From then on only the library's `cleanup()` lets that process end. */
export const listenForLibraryFault = (): void => initLogger('Error', (_level, message) => {
  if (message.includes(LIBRARY_FAULT)) faults++;
  complaints.push(message);
  if (complaints.length > 10) complaints.shift();
});
/** For a fault in a process of its own, and for tests of the new attempt. */
export const noteLibraryFault = (): void => { faults++; };

/**
 * Opens a connection. `open` gives undefined when the connection failed. Only the known fault of the library is answered with a new
 * attempt; every other failure is one of the test.
 */
export async function openDespiteLibraryFault<T>(open: (attempt: number) => Promise<T | undefined>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const before = faults, opened = await open(attempt);
    if (opened !== undefined) return opened;
    // The library's message and its state take different ways to this thread.
    await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    assert.ok(faults > before, `the connection failed, and not by the known fault of the library. Its last messages: ${complaints.join(' | ') || 'none'}`);
    assert.ok(attempt < 3, 'the known fault of the library three times in a row');
  }
}

const ADDRESS = /^a=(candidate:[^\r\n]*|end-of-candidates)\r?\n/gm;
export const withoutAddresses = (sdp: string): string => sdp.replace(ADDRESS, '');

/**
 * Applies an answer while nobody can connect, and only then gives the addresses in it. `offer` must have gone to the other side without
 * addresses. Otherwise the connection can come up while the answer is still being applied. libdatachannel 0.24.6 then starts the data
 * transport twice, and closes the connection without a message (paullouisageneau/libdatachannel#1672, fixed in 0.24.9).
 */
export function applyAnswer(pc: Pick<PeerConnection, 'setRemoteDescription' | 'addRemoteCandidate'>, sdp: string): void {
  pc.setRemoteDescription(withoutAddresses(sdp), 'answer');
  const mid = /^a=mid:(\S+)/m.exec(sdp)?.[1] ?? '0';
  for (const [, address] of sdp.matchAll(ADDRESS)) if (address.startsWith('candidate:')) pc.addRemoteCandidate(address, mid);
}

/** Sends the offer of `pc` to the other side and applies its answer, in the order that applyAnswer needs. */
export async function connectInOrder<T extends { sdp: string }>(pc: Pick<PeerConnection, 'setRemoteDescription' | 'addRemoteCandidate'>, offer: string, reply: (offer: string) => Promise<T | null>): Promise<T> {
  const answer = await reply(withoutAddresses(offer));
  assert.ok(answer, 'the offer was refused');
  applyAnswer(pc, answer.sdp);
  return answer;
}
