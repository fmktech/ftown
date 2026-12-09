// Preload scoped to the test Next.js process. Neon sends SQL to the default
// HTTPS port, while Docker publishes the shim on an available loopback port.
const port = Number(process.env.NEON_SHIM_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('Invalid Neon HTTP shim port');
}

const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (input === 'https://localhost/sql' && init?.method === 'POST' &&
      new Headers(init.headers).get('neon-connection-string') === process.env.DATABASE_URL) {
    return fetch(`https://127.0.0.1:${port}/sql`, init);
  }
  return fetch(input, init);
};
