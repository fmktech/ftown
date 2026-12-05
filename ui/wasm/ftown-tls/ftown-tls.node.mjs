// Node entry (same API as the web entry).
import createFtownTls from './dist/ftown-tls.node.mjs';
import { makeLoader } from './ftown-tls-core.mjs';
export { TlsClient } from './ftown-tls-core.mjs';
export const loadFtownTls = makeLoader(createFtownTls);
