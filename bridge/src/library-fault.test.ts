// Shared by tests in which node-datachannel makes a WebRTC offer.
import assert from 'node:assert/strict';
import { initLogger } from 'node-datachannel';

// libdatachannel 0.24.6 (node-datachannel 0.33.7) breaks about one connection in 10,000 on a busy machine: the first message of the DTLS
// handshake can arrive before the offering side has set its MTU (paullouisageneau/libdatachannel#1657, fixed in 0.24.7). To be removed
// with a node-datachannel that contains the fix.
export const LIBRARY_FAULT = 'Handshake failed: fatal I/O error';
let faults = 0;
/** Needed once in a file whose connections run in its own process. From then on only the library's `cleanup()` lets that process end. */
export const listenForLibraryFault = (): void => initLogger('Error', (_level, message) => { if (message.includes(LIBRARY_FAULT)) faults++; });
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
    assert.ok(faults > before, 'the connection failed, and not by the known fault of the library');
    assert.ok(attempt < 3, 'the known fault of the library three times in a row');
  }
}
