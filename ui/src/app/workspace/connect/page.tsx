import encryption from '../../../../wasm/ftown-tls/dist/manifest.json';
import { buildFiles, mapFiles } from '@/lib/build-files';
import { WorkspaceConnect } from './WorkspaceConnect';

export const dynamic = 'force-static';
export const metadata = {
  manifest: '/workspace/manifest.json',
  icons: { icon: '/workspace/favicon.png', apple: '/workspace/apple-touch-icon.png' },
  other: { 'ftown-workspace-build': process.env.FTOWN_UI_BUILD_ID ?? '',
    // The worker that saves the page takes a copy of the file that is here already only when it is this one.
    'ftown-workspace-encryption': encryption.files['ftown-tls.wasm'].sha256,
    'ftown-workspace-files': buildFiles(),
    'ftown-workspace-map': mapFiles() },
};

export default function WorkspaceConnectPage() { return <WorkspaceConnect />; }
