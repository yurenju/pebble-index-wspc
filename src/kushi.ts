import type { Deps } from "./relay";
import { BUDGET_MS, MAX_WRITES, retryAfterMs, type Failure } from "./append";

export const KUSHI_API_VERSION = "1";
export const DEFAULT_KUSHI_HEADING = "# records";
const REQUEST_TIMEOUT_MS = 15_000;

/** The note in a Kushi vault that Entries are appended to. */
export interface KushiDestination {
  /** e.g. https://kushi.example.com (a trailing slash is ignored). */
  origin: string;
  vaultId: string;
  path: string;
  /** Section heading to append under; null appends at the end of the note. */
  heading: string | null;
}

export type KushiResult = { ok: true; attempts: number } | ({ ok: false; attempts: number } & Failure);

type KushiDeps = Pick<Deps, "fetch" | "now" | "sleep" | "random">;

/**
 * Appends one Entry to the Kushi note with a single `POST append`, retrying
 * 429, 5xx, network errors and timeouts within MAX_WRITES attempts and
 * BUDGET_MS of `startedAtMs`. Kushi deduplicates by `idempotencyKey`.
 */
export async function appendToKushi(
  entry: string,
  dest: KushiDestination,
  integrationKey: string,
  idempotencyKey: string,
  deps: KushiDeps,
  startedAtMs: number,
): Promise<KushiResult> {
  const url =
    `${dest.origin.replace(/\/+$/, "")}/api/vaults/${encodeURIComponent(dest.vaultId)}/append?` +
    new URLSearchParams({ path: dest.path });
  const body = JSON.stringify(dest.heading === null ? { text: entry } : { heading: dest.heading, text: entry });
  const elapsed = () => deps.now() - startedAtMs;
  let attempts = 0;
  let backoffs = 0;
  let last: Failure & { response: Response | null } = { status: null, code: null, message: null, response: null };

  const giveUp = (failure: Failure): KushiResult => ({
    ok: false,
    attempts,
    status: failure.status,
    code: failure.code,
    message: failure.message,
  });
  const backoffDelay = () => Math.min(8000, 500 * 2 ** backoffs++) + deps.random() * 250;

  for (;;) {
    const remaining = BUDGET_MS - elapsed();
    if (remaining <= 0) return giveUp({ ...last, code: "BUDGET_EXCEEDED" });
    attempts++;
    try {
      const res = await deps.fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${integrationKey}`,
          "kushi-api-version": KUSHI_API_VERSION,
          "idempotency-key": idempotencyKey,
          "content-type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
      });
      if (res.ok) return { ok: true, attempts };
      last = { status: res.status, ...(await readKushiError(res)), response: res };
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      last = {
        status: null,
        code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        message: err instanceof Error ? err.message : String(err),
        response: null,
      };
    }

    let delay: number;
    if (last.status === null || [500, 502, 503, 504].includes(last.status)) delay = backoffDelay();
    else if (last.status === 429) delay = retryAfterMs(last.response, deps.now()) ?? backoffDelay();
    else return giveUp(last);

    if (attempts >= MAX_WRITES) return giveUp(last);
    if (elapsed() + delay > BUDGET_MS) return giveUp({ ...last, code: "BUDGET_EXCEEDED" });
    await deps.sleep(delay);
  }
}

/** Kushi errors look like `{"error": "invalid_token", "message": "…"}`. */
async function readKushiError(res: Response): Promise<{ code: string | null; message: string | null }> {
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    return {
      code: typeof body.error === "string" ? body.error : null,
      message: typeof body.message === "string" ? body.message : null,
    };
  } catch {
    return { code: null, message: null };
  }
}
