/** An address that ftown does not have. */
export default function NotFound() {
  return <main className="flex min-h-dvh items-center justify-center p-6">
    <div className="w-full max-w-md">
      <h1 className="text-xl font-bold">This page does not exist</h1>
      <p className="mt-2 mb-5">Check the address, or go to your workspace.</p>
      <a className="btn-accent inline-flex min-h-11 items-center" href="/workspace/connect">Open ftown</a>
    </div>
  </main>;
}
