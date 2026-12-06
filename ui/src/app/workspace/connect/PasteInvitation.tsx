'use client';
import { useState } from 'react';
import { invalidInvitation, invitationFragment } from './invitation-qr';
import { QrScanner } from './QrScanner';

export function PasteInvitation({ open }: { open: (fragment: string) => void }) {
  const [error, setError] = useState('');
  return <div className="space-y-3">
    <QrScanner open={open} />
    <form className="space-y-2" onSubmit={event => {
      event.preventDefault();
      const input = event.currentTarget.elements.namedItem('invitation') as HTMLInputElement;
      try {
        const fragment = invitationFragment(input.value);
        input.value = ''; setError(''); open(fragment);
      } catch { setError(invalidInvitation); }
    }}>
      <label className="block text-sm">Private invitation link<input name="invitation" type="password" autoComplete="off" required
        className="block min-h-11 w-full rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-3" /></label>
      <button className="btn-ghost min-h-11">Open invitation</button>
      {error && <p role="alert">{error}</p>}
    </form>
  </div>;
}
