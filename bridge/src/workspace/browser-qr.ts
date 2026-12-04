import qrcode from 'qrcode-generator';
import { createPrivateFile } from './device.js';

/** The invitation is encoded locally and the resulting file is itself an enrollment secret. */
export function writeWorkspaceInviteQr(path: string, invitationUrl: string): void {
  const qr = qrcode(0, 'M');
  qr.addData(invitationUrl, 'Byte');
  qr.make();
  if (!createPrivateFile(path, qr.createSvgTag({ cellSize: 6, margin: 24 }))) throw new Error('QR destination already exists. Choose a new file.');
}
