import { expect, it } from 'vitest';
import nextConfig from '../../next.config';

it('allows the camera only on the device invitation page', async () => {
  const rules = await nextConfig.headers!();
  const policy = (pathname: string) => rules
    .filter(rule => rule.source === pathname || (rule.source.startsWith('/((?!') && new RegExp(`^${rule.source}$`).test(pathname)))
    .flatMap(rule => rule.headers.filter(header => header.key === 'Permissions-Policy').map(header => header.value));
  expect(policy('/workspace/connect')).toEqual(['camera=(self), microphone=(), geolocation=()']);
  for (const path of ['/', '/workspace', '/workspace/connect/x', '/settings'])
    expect(policy(path)).toEqual(['camera=(), microphone=(), geolocation=()']);
  for (const rule of rules) expect(rule.headers.map(header => header.key)).toContain('Content-Security-Policy');
});
