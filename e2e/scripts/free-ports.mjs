import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

/**
 * Free ports for bridges that start only after more setup. They lie under the ephemeral ranges of Linux and macOS: a port from
 * listen(0) could go to any other connection in the meantime. From 10100, because fetch refuses port 10080.
 */
export async function freePorts(count, pick = () => randomInt(10_100, 20_000)) {
  const ports = new Set();
  while (ports.size < count) {
    const port = pick(), server = createServer();
    try {
      server.listen(port);
      await once(server, 'listening');
    } catch (error) {
      if (error.code === 'EADDRINUSE') continue;
      throw error;
    }
    server.close();
    await once(server, 'close');
    ports.add(port);
  }
  return [...ports];
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.stdout.write((await freePorts(Number(process.argv[2]))).join('\n') + '\n');
}
