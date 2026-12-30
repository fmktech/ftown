import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** What the page of the workspace can load: not the parts of other pages. */
const OURS = /^(?:css|chunks(?:\/app(?=\/(?:layout|error|global-error)-)|\/app\/workspace\/connect)?)\/(?!framework-|main-[0-9a-f]{16}\.)(?:[^/]*[-.])?[0-9a-f]{16}\.(?:js|css)$/;

/**
 * Only while the page is built: its scripts and styles are written by then. The path of each one whose name carries its content,
 * and the SHA-256 of what is in it. The worker that saves the page compares older copies with it.
 */
export function buildFiles(dir = join(process.cwd(), '.next/static')): string {
  if (process.env.NEXT_PHASE !== 'phase-production-build') return '';
  return ['chunks', 'css'].flatMap(folder => {
    let names: string[] = [];
    try { names = readdirSync(join(dir, folder), { recursive: true }) as string[]; } catch { /* No styles of their own. */ }
    return names.map(name => `${folder}/${name}`);
  }).filter(name => OURS.test(name)).sort()
    .map(name => `${name} ${createHash('sha256').update(readFileSync(join(dir, name))).digest('base64')}`).join(' ');
}

/**
 * Those of them that `import("@/components/map")` loads, as the build itself has noted it: scripts, styles and shared parts.
 * It takes the path of the one file: Next puts what a path here names into the function of the page, and of a folder all that is in it.
 */
export function mapFiles(file = join(process.cwd(), '.next/react-loadable-manifest.json')): string {
  if (process.env.NEXT_PHASE !== 'phase-production-build') return '';
  try {
    const parts = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { files: string[] }>;
    const files = Object.entries(parts).filter(([name]) => name.endsWith(' -> @/components/map')).flatMap(([, part]) => part.files);
    return [...new Set(files)].map(name => name.replace(/^static\//, '')).filter(name => OURS.test(name)).sort().join(' ');
  } catch { return ''; } // scripts/page-weight.mjs is red then.
}
