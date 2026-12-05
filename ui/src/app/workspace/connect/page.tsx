import { WorkspaceConnect } from './WorkspaceConnect';

export const dynamic = 'force-static';
export const metadata = { manifest: '/workspace/manifest.json', other: { 'ftown-workspace-build': process.env.FTOWN_UI_BUILD_ID ?? '' } };

export default function WorkspaceConnectPage() { return <WorkspaceConnect />; }
