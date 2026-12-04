import { resolve } from 'node:path';
import type { Command } from 'commander';
import { lanAddress } from '../peer-lan-address.js';
import { abortWorkspaceCutover, commitWorkspaceCutover, inspectWorkspaceCutover, stageWorkspaceCutover } from './cutover.js';
import { readCutoverFile } from './cutover-storage.js';

function checkedLan(value?: string) {
  if (!value) return undefined;
  const url = new URL('tcp://' + value);
  const address = { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 47641) };
  if (!lanAddress(address) || url.username || url.password || url.pathname || url.search || url.hash) {
    throw new Error('Use --lan PRIVATE_IP:PORT');
  }
  return address;
}

async function readSecret(file: string): Promise<string> {
  return readCutoverFile(resolve(file), 4096).toString('utf8').replace(/\r?\n$/, '');
}

export function registerWorkspaceCutoverCommands(program: Command, dir: () => string): void {
  program.description('Stage and activate an independent workspace on an offline account-v2 bridge');
  const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const stageOptions = (command: Command) => command
    .requiredOption('--expect-account <id>', 'Independently verified account-v2 ID')
    .requiredOption('--expect-head <hash>', 'Independently verified account-v2 head')
    .option('--name <name>', 'Workspace bridge label')
    .option('--lan <host:port>', 'Private workspace peer address');

  program.command('inspect').description('Read the local checkpoint and activation state')
    .action(async () => output(await inspectWorkspaceCutover(dir())));
  stageOptions(program.command('stage-init').description('Stage a new enrollment bridge and recovery kit'))
    .requiredOption('--policy <mode>', 'strict or standard')
    .requiredOption('--recovery-kit <file>', 'New recovery kit outside the bridge data directory')
    .requiredOption('--passphrase-file <file>', 'Owner-only recovery passphrase file')
    .action(async (opts) => {
      if (opts.policy !== 'strict' && opts.policy !== 'standard') throw new Error('Expected strict or standard workspace policy');
      output(await stageWorkspaceCutover({ dataDir: dir(), expectedAccount: opts.expectAccount, expectedHead: opts.expectHead,
        label: opts.name, lan: checkedLan(opts.lan), kind: 'init', policy: opts.policy, kit: resolve(opts.recoveryKit),
        readPassphrase: () => readSecret(opts.passphraseFile) }));
    });
  stageOptions(program.command('stage-join <locator>').description('Stage this bridge using a fresh, independently approved invitation'))
    .requiredOption('--expect-workspace <id>', 'Workspace ID obtained outside the invitation')
    .requiredOption('--secret-file <file>', 'Owner-only invitation secret file')
    .action(async (locator, opts) => {
      output(await stageWorkspaceCutover({ dataDir: dir(), expectedAccount: opts.expectAccount, expectedHead: opts.expectHead,
        label: opts.name, lan: checkedLan(opts.lan), kind: 'join', workspaceId: opts.expectWorkspace, locator,
        readSecret: () => readSecret(opts.secretFile), onPending: (code, id) => {
          console.error(`Compare ${code} on both devices. On the enrollment bridge run ftown approve ${id} ${code}`);
        } }));
    });
  program.command('commit').description('Activate or resume the separately approved cutover')
    .requiredOption('--approve <hash>', 'Activation approval confirmed out of band')
    .action(async opts => output(await commitWorkspaceCutover(dir(), opts.approve)));
  program.command('abort').description('Archive staged credentials before activation')
    .requiredOption('--expect-head <hash>', 'Account-v2 head recorded when staging began')
    .action(async opts => output({ archive: await abortWorkspaceCutover(dir(), opts.expectHead) }));
}
