import { Command } from 'commander';

// A SHA-256 endpoint ID is 43 base64url characters with two padding bits in its last character.
const dashEndpointId = /^-[A-Za-z0-9_-]{41}[AEIMQUYcgkosw048]$/;

export class EndpointIdCommand extends Command {
  constructor(parent: Command, name: string, args: string) {
    super(name);
    this.arguments(args).copyInheritedSettings(parent);
    parent.addCommand(this);
  }

  override parseOptions(argv: string[]) {
    const parsed = super.parseOptions(argv);
    // Commander puts the first unknown option and all following positional arguments in unknown.
    // Recover endpoint IDs while leaving real options, including help and typos, to Commander.
    if (!dashEndpointId.test(parsed.unknown[0] ?? '')) return parsed;
    for (const [index, arg] of parsed.unknown.entries()) {
      if (arg === '--') {
        return { operands: parsed.operands.concat(parsed.unknown.slice(index + 1)), unknown: [] };
      }
      if (arg.length > 1 && arg.startsWith('-') && !dashEndpointId.test(arg)) {
        return { operands: parsed.operands, unknown: parsed.unknown.slice(index) };
      }
      parsed.operands.push(arg);
    }
    return { operands: parsed.operands, unknown: [] };
  }
}
