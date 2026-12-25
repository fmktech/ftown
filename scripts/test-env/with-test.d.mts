import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
export function endsWithTest(owner?: number): string;
export function startWithTest(command: string, args: readonly string[]): ChildProcess & { stdout: Readable; stderr: Readable; signal(name: NodeJS.Signals): Promise<void> };
