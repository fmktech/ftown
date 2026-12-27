/** Pauses between the tries, half a minute in all: whoever starts Solo waits for it. */
export const DOWNLOAD_PAUSES_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000];

export interface DownloadOptions {
  /** For the messages, for example "hub binary". */
  what: string;
  failed(message: string): Error;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  pause?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** GitHub sometimes refuses a public file for a moment, also with 403. A file that is not there (404) will not be there in a minute either. */
const passes = (status: number) => status === 403 || status === 408 || status === 429 || status >= 500;

const reason = (error: unknown): string => {
  const { message, cause } = error instanceof Error ? error : new Error(String(error));
  return cause instanceof Error ? `${message} (${cause.message})` : message;
};

/** The whole file, not checked: the caller compares its checksum, and a wrong one is no reason to ask again. */
export async function download(url: string, options: DownloadOptions): Promise<Buffer> {
  const { what, failed, fetchImpl = fetch, log = line => console.log(line), pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = options;
  for (let tries = 1; ; tries++) {
    let why: string | undefined;
    try {
      const response = await fetchImpl(url);
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      why = `HTTP ${response.status}`;
      if (!passes(response.status)) throw failed(`${what} download failed: ${why} from ${url}`);
    } catch (error) {
      if (why !== undefined || (error instanceof Error && error.name === 'AbortError')) throw error;
      why = reason(error);
    }
    const wait = DOWNLOAD_PAUSES_MS[tries - 1];
    if (wait === undefined) throw failed(`${what} download failed after ${tries} tries: ${why} from ${url}. Check the connection or try again in a few minutes`);
    log(`[Solo] ${what} download: ${why}. Trying again in ${wait / 1000} s`);
    await pause(wait);
  }
}
