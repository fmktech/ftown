import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';

/**
 * A way to a local port that can die as a real line does when a computer changes its network: from then on nothing passes, and
 * neither end gets a word. New connections pass, unless `away`.
 */
export async function swallowingProxy(target: number, cleanup: (fn: () => void) => void) {
  const lines = new Set<{ dead: boolean; ends: Socket[] }>();
  const state = { away: false, connections: 0 };
  const server = createServer(near => {
    state.connections++;
    const line = { dead: state.away, ends: [near] };
    lines.add(line);
    near.on('error', () => {});
    if (line.dead) return near.resume();
    const far = connect(target, '127.0.0.1');
    line.ends.push(far);
    for (const [from, to] of [[near, far], [far, near]]) {
      from.on('data', bytes => { if (!line.dead) to.write(bytes); });
      from.on('error', () => {});
      from.on('close', () => { if (!line.dead) to.destroy(); });
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup(() => { for (const { ends } of lines) for (const end of ends) end.destroy(); server.close(); });
  return { port: (server.address() as { port: number }).port, swallow() { for (const line of lines) line.dead = true; }, state };
}
