import { parseArgs } from 'node:util';
import { apiResponse, loadPointer, setPeerTarget } from './cli-client.js';
import { extractBridgeOption } from './peers-cli.js';
import {
  PORT_FORWARD_LOCAL, type PortForwardAdded, type PortForwardCommand, type PortForwardInfo, type PortForwardList,
  type PortForwardNetwork, type PortForwardProbe,
} from './port-forward-protocol.js';

export interface ForwardCliDeps {
  send(command: PortForwardCommand): Promise<{ status: number; body: unknown }>;
  env: Record<string, string | undefined>;
  out(line: string): void;
  err(line: string): void;
}

const usage = `Usage: ftown forward <port> --bridge <name|id> [--local-port <n>] [--json]
       ftown forward list [--json]
       ftown forward stop <id>

Opens a port of another computer on this computer's localhost. The bridge
keeps the forward after this command ends and after a restart. It listens
on this computer only.`;

const portPattern = /^[1-9][0-9]{0,4}$/;
const failedText = 'The forward request failed.';
const networks: readonly string[] = ['lan', 'webrtc', 'forwarded'];
const probes: readonly string[] = ['listening', 'nothing', 'unconfirmed'];

const defaults: ForwardCliDeps = {
  send: async (command) => {
    setPeerTarget(null);
    return apiResponse(loadPointer(), 'POST', PORT_FORWARD_LOCAL, command);
  },
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** Text shown to the user: control characters become spaces (the length is kept, so columns still line up). */
function plain(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

function isPort(value: string): boolean {
  return portPattern.test(value) && Number(value) <= 65535;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isForward(value: unknown): value is PortForwardInfo {
  return isRecord(value) && isText(value.id) && isCount(value.localPort) && isRecord(value.bridge) && isText(value.bridge.name)
    && isCount(value.remotePort) && isText(value.state) && isCount(value.connections) && isCount(value.bytesSent)
    && isCount(value.bytesReceived) && (value.detail === undefined || isText(value.detail));
}

function isAdded(value: unknown): value is PortForwardAdded {
  return isRecord(value) && isForward(value.forward) && networks.includes(value.network as PortForwardNetwork)
    && probes.includes(value.remote as PortForwardProbe) && (value.via === undefined || isText(value.via));
}

function isList(value: unknown): value is PortForwardList {
  return isRecord(value) && Array.isArray(value.forwards) && value.forwards.every(isForward);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  // 1023.95 would print as 1024.0: show it in the next unit instead.
  while (value >= 1023.95 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function networkLabel(network: PortForwardNetwork, via: string | undefined): string {
  if (network === 'lan') return 'LAN';
  if (network === 'webrtc') return 'direct';
  return `via ${via ?? 'another bridge'}`;
}

/** The text lines for a reply already checked by the command's guard; null when the reply does not have the expected shape. */
function render(command: PortForwardCommand, body: unknown, json: boolean): string[] | null {
  if (command.action === 'add') {
    if (!isAdded(body)) return null;
    if (json) return [JSON.stringify(body, null, 2)];
    const { forward, network, via, remote } = body;
    const lines = [`http://localhost:${forward.localPort} -> ${forward.bridge.name} port ${forward.remotePort} `
      + `(${networkLabel(network, via)})`];
    if (remote === 'nothing') lines.push(`Nothing listens on port ${forward.remotePort} there yet. Connections will work once it does.`);
    if (remote === 'unconfirmed') lines.push(`Could not confirm that port ${forward.remotePort} answers on ${forward.bridge.name}.`);
    lines.push(`Stop it with: ftown forward stop ${forward.id}`);
    return lines;
  }
  if (command.action === 'list') {
    if (!isList(body)) return null;
    if (json) return [JSON.stringify(body, null, 2)];
    const { forwards } = body;
    if (!forwards.length) return ['No forwards.'];
    const headings = ['ID', 'LOCAL PORT', 'BRIDGE', 'REMOTE PORT', 'STATE', 'OPEN', 'SENT', 'RECEIVED'];
    const rows = forwards.map((item) => [
      item.id, String(item.localPort), item.bridge.name, String(item.remotePort), item.state,
      String(item.connections), formatBytes(item.bytesSent), formatBytes(item.bytesReceived),
    ]);
    const widths = headings.map((heading, column) => Math.max(heading.length, ...rows.map((row) => row[column].length)));
    const line = (cells: string[]): string => cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column])))
      .join('  ');
    const lines = [line(headings)];
    forwards.forEach((item, index) => {
      lines.push(line(rows[index]));
      if (item.detail) lines.push(`  ${item.detail}`);
    });
    return lines;
  }
  if (!isRecord(body) || !isText(body.stopped)) return null;
  return json ? [JSON.stringify(body, null, 2)] : [`Stopped forward ${body.stopped}.`];
}

export async function runForward(raw: string[], deps: Partial<ForwardCliDeps> = {}): Promise<number> {
  const io: ForwardCliDeps = { ...defaults, ...deps };
  if (!raw.length || raw.includes('--help') || raw.includes('-h')) {
    io.out(usage);
    return 0;
  }
  const usageError = (): number => {
    io.err(usage);
    return 2;
  };
  const badPort = (value: string): number => {
    io.err(`${plain(value)} is not a port number (1 to 65535).`);
    return 2;
  };
  let positionals: string[];
  let values: { 'local-port'?: string; json?: boolean };
  let target: string | null;
  try {
    const extracted = extractBridgeOption(raw);
    target = extracted.target;
    ({ positionals, values } = parseArgs({
      args: extracted.args, allowPositionals: true, strict: true,
      options: { 'local-port': { type: 'string' }, json: { type: 'boolean' } },
    }));
  } catch {
    return usageError();
  }
  const [action, ...operands] = positionals;
  const localPort = values['local-port'];
  const json = values.json === true;
  let command: PortForwardCommand;
  if (action === undefined) return usageError();
  if (action === 'help') {
    if (operands.length || target !== null || localPort !== undefined || json) return usageError();
    io.out(usage);
    return 0;
  }
  if (action === 'list' || action === 'stop') {
    if (target !== null || localPort !== undefined) return usageError();
    if (action === 'list') {
      if (operands.length) return usageError();
      command = { action: 'list' };
    } else {
      if (operands.length !== 1 || !operands[0] || json) return usageError();
      command = { action: 'stop', id: operands[0] };
    }
  } else {
    if (operands.length) return usageError();
    if (!isPort(action)) return badPort(action);
    if (localPort !== undefined && !isPort(localPort)) {
      io.err('--local-port must be a port number (1 to 65535).');
      return 2;
    }
    const bridge = (target ?? io.env.FTOWN_BRIDGE ?? '').trim();
    if (!bridge) {
      io.err('Choose the other computer with --bridge <name|id> (see ftown bridges).');
      return 2;
    }
    command = { action: 'add', bridge, port: Number(action), ...(localPort === undefined ? {} : { localPort: Number(localPort) }) };
  }
  let reply: { status: number; body: unknown };
  try {
    reply = await io.send(command);
  } catch (error) {
    io.err(plain((error instanceof Error ? error.message : String(error)) || failedText));
    return 1;
  }
  if (reply.status !== 200) {
    const error = (reply.body as { error?: unknown } | null)?.error;
    io.err(typeof error === 'string' && error ? plain(error) : failedText);
    return 1;
  }
  const lines = render(command, reply.body, json);
  if (!lines) {
    io.err(failedText);
    return 1;
  }
  for (const line of lines) io.out(json ? line : plain(line));
  return 0;
}
