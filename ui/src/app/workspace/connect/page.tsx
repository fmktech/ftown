import { WorkspaceConnect } from './WorkspaceConnect';

export const dynamic = 'force-static';
export const metadata = {
  manifest: '/workspace/manifest.json',
  icons: { icon: '/workspace/favicon.png', apple: '/workspace/apple-touch-icon.png' },
  other: { 'ftown-workspace-build': process.env.FTOWN_UI_BUILD_ID ?? '' },
};

export default function WorkspaceConnectPage() { return <WorkspaceConnect />; }
