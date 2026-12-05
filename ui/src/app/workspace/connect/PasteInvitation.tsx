'use client';
import { useState } from 'react';
import { parseWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';

export function PasteInvitation({ open }: { open: (fragment: string) => void }) {
  const [error, setError] = useState('');
  return <form className="space-y-2" onSubmit={event => {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem('invitation') as HTMLInputElement;
    try {
      const url = new URL(input.value.trim());
      if (url.origin !== location.origin || url.pathname !== '/workspace/connect') throw new Error();
      parseWorkspacePairingLink(url.hash, location.origin);
      input.value = ''; setError(''); open(url.hash);
    } catch { setError('Use a current device invitation for this FTown site.'); }
  }}>
    <label className="block text-sm">Private invitation link<input name="invitation" type="password" autoComplete="off" required
      className="block min-h-11 w-full rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-3" /></label>
    <button className="btn-ghost min-h-11">Open invitation</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}
