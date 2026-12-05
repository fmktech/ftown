// Browser / worker entry. Imports nothing Node-specific.
import createFtownTls from './dist/ftown-tls.web.mjs';
import { makeLoader } from './ftown-tls-core.mjs';
export { TlsClient } from './ftown-tls-core.mjs';
export const loadFtownTls = makeLoader(createFtownTls);
