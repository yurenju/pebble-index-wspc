import { verifyPebbleRequest } from "./auth";
import { appendEntry, type Failure, type WspcDestination } from "./append";
import { appendToKushi, DEFAULT_KUSHI_HEADING, type KushiDestination } from "./kushi";
import { DEFAULT_TIMEZONE, formatEntry, normalizeTranscript } from "./entry";

const DEDUP_TTL_S = 30 * 24 * 60 * 60;

export interface Env {
  PEBBLE_SIGNING_SECRET: string;
  TIMEZONE?: string;
  // WSPC Drive Destination (optional, all or nothing).
  WSPC_API_KEY?: string;
  WSPC_LIBRARY_ID?: string;
  DESTINATION_PATH?: string;
  // Kushi Destination (optional, all or nothing; KUSHI_HEADING defaults to "# records", "" = end of note).
  KUSHI_ORIGIN?: string;
  KUSHI_VAULT_ID?: string;
  KUSHI_PATH?: string;
  KUSHI_HEADING?: string;
  KUSHI_INTEGRATION_KEY?: string;
  DELIVERIES: KVNamespace;
}

/** Everything the Relay needs from the outside world, injectable for tests. */
export interface Deps {
  fetch: typeof fetch;
  /** Current time in Unix milliseconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Uniform random in [0, 1). */
  random: () => number;
  log: (level: "warn" | "error", data: Record<string, unknown>) => void;
}

export function createRelay(deps: Deps) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const startedAtMs = deps.now();
      if (request.method !== "POST") return text(405, "method not allowed");
      if (new URL(request.url).pathname !== "/") return text(404, "not found");

      const auth = await verifyPebbleRequest(request, env.PEBBLE_SIGNING_SECRET, startedAtMs);
      if (!auth.ok) return text(auth.status, auth.reason);

      const config = readConfig(env);
      if (!config.ok) {
        deps.log("error", { event: "config_invalid", delivery: auth.headers.delivery, problems: config.problems });
        return text(503, "config invalid");
      }
      if (auth.headers.isTest) return text(200, "test");

      const parsed = await parseBody(auth.rawBody, request.headers.get("content-type"));
      if (!parsed.ok) return text(400, parsed.reason);

      const normalized = normalizeTranscript(parsed.transcript);
      if (normalized === "") return text(200, "empty");

      const { delivery } = auth.headers;
      const writeFailed = (destination: DestinationName, failure: Failure, attempts: number, entry: string | null) => {
        deps.log("error", {
          event: "write_failed",
          destination,
          delivery,
          trigger: auth.headers.trigger,
          recordedAt: new Date(parsed.recordedAt).toISOString(),
          status: failure.status,
          code: failure.code,
          message: failure.message,
          attempts,
          elapsedMs: deps.now() - startedAtMs,
          transcript: parsed.transcript,
          entry,
        });
        return "failed" as const;
      };

      let entry: string;
      try {
        entry = formatEntry(parsed.recordedAt, normalized, env.TIMEZONE || DEFAULT_TIMEZONE);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        const failure = { status: null, code: "INVALID_TIMEZONE", message: err.message };
        if (config.wspc) writeFailed("wspc", failure, 0, null);
        if (config.kushi) writeFailed("kushi", failure, 0, null);
        return text(503, "write failed");
      }

      const writeWspc = async ({ dest, apiKey }: WspcConfig): Promise<Outcome> => {
        const kvKey = `delivery:${delivery}`;
        try {
          if ((await env.DELIVERIES.get(kvKey)) !== null) return "duplicate";
        } catch (err) {
          // Better a duplicate Entry than a lost one.
          deps.log("warn", { event: "dedup_check_failed", delivery, message: errorMessage(err) });
        }

        const result = await appendEntry(entry, dest, apiKey, deps, startedAtMs);
        if (!result.ok) return writeFailed("wspc", result, result.attempts, entry);
        if (result.repaired) deps.log("warn", { event: "marker_repaired", reason: result.repaired, delivery });

        try {
          await env.DELIVERIES.put(
            kvKey,
            JSON.stringify({ recordedAt: parsed.recordedAt, writtenAt: new Date(deps.now()).toISOString() }),
            { expirationTtl: DEDUP_TTL_S },
          );
        } catch (err) {
          deps.log("warn", { event: "dedup_store_failed", delivery, message: errorMessage(err) });
        }
        return "written";
      };

      const writeKushi = async ({ dest, integrationKey }: KushiConfig): Promise<Outcome> => {
        // No KV lookup: Kushi deduplicates by Idempotency-Key.
        const result = await appendToKushi(entry, dest, integrationKey, delivery, deps, startedAtMs);
        return result.ok ? "written" : writeFailed("kushi", result, result.attempts, entry);
      };

      const [wspc, kushi] = await Promise.all([
        config.wspc ? writeWspc(config.wspc) : null,
        config.kushi ? writeKushi(config.kushi) : null,
      ]);
      if (wspc === "failed" || kushi === "failed") return text(503, "write failed");
      // With Kushi configured the Relay can't tell whether Kushi saw this delivery before.
      if (wspc === "duplicate" && kushi === null) return text(200, "duplicate");
      return text(200, "ok");
    },
  };
}

type DestinationName = "wspc" | "kushi";
type Outcome = "written" | "duplicate" | "failed";

interface WspcConfig {
  dest: WspcDestination;
  apiKey: string;
}

interface KushiConfig {
  dest: KushiDestination;
  integrationKey: string;
}

type ConfigResult =
  | { ok: true; wspc: WspcConfig | null; kushi: KushiConfig | null }
  | { ok: false; problems: string[] };

/**
 * Reads which Destinations are configured. Each is optional, but one that is
 * only partly configured, or neither being configured, is an error.
 */
export function readConfig(env: Env): ConfigResult {
  const problems: string[] = [];

  const wspcVars = { WSPC_LIBRARY_ID: env.WSPC_LIBRARY_ID, DESTINATION_PATH: env.DESTINATION_PATH, WSPC_API_KEY: env.WSPC_API_KEY };
  const wspcSet = present(wspcVars);
  let wspc: WspcConfig | null = null;
  if (wspcSet.length === Object.keys(wspcVars).length) {
    wspc = { dest: { libraryId: env.WSPC_LIBRARY_ID!, path: env.DESTINATION_PATH! }, apiKey: env.WSPC_API_KEY! };
  } else if (wspcSet.length > 0) {
    problems.push(`wspc: missing ${missing(wspcVars).join(", ")}`);
  }

  const kushiVars = {
    KUSHI_ORIGIN: env.KUSHI_ORIGIN,
    KUSHI_VAULT_ID: env.KUSHI_VAULT_ID,
    KUSHI_PATH: env.KUSHI_PATH,
    KUSHI_INTEGRATION_KEY: env.KUSHI_INTEGRATION_KEY,
  };
  const kushiSet = present(kushiVars);
  let kushi: KushiConfig | null = null;
  if (kushiSet.length === Object.keys(kushiVars).length) {
    kushi = {
      dest: {
        origin: env.KUSHI_ORIGIN!,
        vaultId: env.KUSHI_VAULT_ID!,
        path: env.KUSHI_PATH!,
        heading: env.KUSHI_HEADING === undefined ? DEFAULT_KUSHI_HEADING : env.KUSHI_HEADING === "" ? null : env.KUSHI_HEADING,
      },
      integrationKey: env.KUSHI_INTEGRATION_KEY!,
    };
  } else if (kushiSet.length > 0 || env.KUSHI_HEADING !== undefined) {
    problems.push(`kushi: missing ${missing(kushiVars).join(", ")}`);
  }

  if (problems.length > 0) return { ok: false, problems };
  if (!wspc && !kushi) return { ok: false, problems: ["no destination configured"] };
  return { ok: true, wspc, kushi };
}

function present(vars: Record<string, string | undefined>) {
  return Object.keys(vars).filter((k) => vars[k]);
}

function missing(vars: Record<string, string | undefined>) {
  return Object.keys(vars).filter((k) => !vars[k]);
}

type ParseResult = { ok: true; recordedAt: number; transcript: string } | { ok: false; reason: string };

async function parseBody(rawBody: ArrayBuffer, contentType: string | null): Promise<ParseResult> {
  let form: FormData;
  try {
    form = await new Response(rawBody, { headers: contentType ? { "content-type": contentType } : {} }).formData();
  } catch {
    return { ok: false, reason: "invalid multipart body" };
  }
  const recordedAt = form.get("recordedAt");
  // Must also fit in a Date (±8.64e15 ms), or formatting the Entry would throw.
  if (
    typeof recordedAt !== "string" ||
    !/^-?\d+$/.test(recordedAt) ||
    Number.isNaN(new Date(Number(recordedAt)).getTime())
  ) {
    return { ok: false, reason: "invalid recordedAt" };
  }
  const transcript = form.get("transcription");
  if (typeof transcript !== "string") return { ok: false, reason: "missing transcription" };
  return { ok: true, recordedAt: Number(recordedAt), transcript };
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

function text(status: number, body: string) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
