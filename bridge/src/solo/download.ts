/** Pauses between the tries, half a minute in all. */
export const DOWNLOAD_PAUSES_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000];
/** No try begins later than this after the first one. Somebody waits, and a server that says nothing takes minutes for each. */
const LAST_TRY_MS = 120_000;

export interface DownloadOptions {
  /** For the messages, for example "hub binary". */
  what: string;
  failed(message: string): Error;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  pause?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  signal?: AbortSignal;
  now?: () => number;
}

/** GitHub sometimes refuses a public file for a moment, also with 403. A file that is not there (404) will not be there in a minute either. */
const passes = (status: number) => status === 403 || status === 408 || status === 429 || status >= 500;

const reason = (error: unknown): string => {
  const { message, cause } = error instanceof Error ? error : new Error(String(error));
  return cause instanceof Error ? `${message} (${cause.message})` : message;
};

/** The whole file, not checked: the caller compares its checksum, and a wrong one is no reason to ask again. */
export async function download(url: string, options: DownloadOptions): Promise<Buffer> {
  const { what, failed, fetchImpl = fetch, log = line => console.log(line), pause = ms => new Promise(resolve => setTimeout(resolve, ms)), signal, now = () => performance.now() } = options;
  const began = now();
  for (let tries = 1; ; tries++) {
    signal?.throwIfAborted();
    let why: string | undefined;
    try {
      const response = await fetchImpl(url, { signal });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      why = `HTTP ${response.status}`;
      if (!passes(response.status)) throw failed(`${what} download failed: ${why} from ${url}`);
    } catch (error) {
      signal?.throwIfAborted();
      if (why !== undefined) throw error;
      why = reason(error);
    }
    const wait = DOWNLOAD_PAUSES_MS[tries - 1];
    if (wait === undefined || now() - began + wait > LAST_TRY_MS) throw failed(`${what} download failed after ${tries} ${tries === 1 ? 'try' : 'tries'}: ${why} from ${url}. Check the connection or try again in a few minutes`);
    log(`[Solo] ${what} download: ${why}. Trying again in ${wait / 1000} s`);
    await pause(wait);
  }
}
