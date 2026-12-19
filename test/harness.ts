import { createRelay, type Deps, type Env } from "../src/relay";

export const SECRET = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
export const LIB = "lib_TEST";
export const PATH = "00-inbox/pebble-index-records.md";
export const MARKER = "<!-- pebble-relay:end -->";
export const API_KEY = "wspc_test_key";
export const KUSHI_ORIGIN = "https://kushi.example.com";
export const KUSHI_VAULT = "vault_TEST";
export const KUSHI_PATH = "journal/pebble.md";
export const KUSHI_KEY = "kushi_ik_test";

/** Env that configures only Kushi (WSPC vars removed). */
export const KUSHI_ONLY: Partial<Env> = {
  WSPC_API_KEY: undefined,
  WSPC_LIBRARY_ID: undefined,
  DESTINATION_PATH: undefined,
  KUSHI_ORIGIN,
  KUSHI_VAULT_ID: KUSHI_VAULT,
  KUSHI_PATH,
  KUSHI_INTEGRATION_KEY: KUSHI_KEY,
};

/** Env that configures Kushi on top of the default WSPC destination. */
export const BOTH: Partial<Env> = {
  KUSHI_ORIGIN,
  KUSHI_VAULT_ID: KUSHI_VAULT,
  KUSHI_PATH,
  KUSHI_INTEGRATION_KEY: KUSHI_KEY,
};

/** 2026-11-09 05:33:20 UTC */
export const NOW_MS = 1_794_202_400_000;

export class FakeClock {
  ms = NOW_MS;
  sleeps: number[] = [];
  now = () => this.ms;
  sleep = async (ms: number) => {
    this.sleeps.push(ms);
    this.ms += ms;
  };
}

export class FakeKV {
  store = new Map<string, string>();
  puts: { key: string; value: string; options?: KVNamespacePutOptions }[] = [];
  gets: string[] = [];
  failGet = false;
  failPut = false;

  async get(key: string): Promise<string | null> {
    this.gets.push(key);
    if (this.failGet) throw new Error("kv get down");
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string, options?: KVNamespacePutOptions): Promise<void> {
    this.puts.push({ key, value, options });
    if (this.failPut) throw new Error("kv put down");
    this.store.set(key, value);
  }

  get touched() {
    return this.gets.length + this.puts.length;
  }
}

export type Injected =
  | { status: number; code?: string; message?: string; headers?: Record<string, string> }
  | { throw: Error };

export interface DriveCall {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  signal: AbortSignal | undefined;
}

/**
 * In-memory stand-in for one WSPC Drive file, following the semantics observed
 * against the real API: edit needs a unique old_string, PUT is guarded by
 * expected_entry_version (0 = must not exist).
 */
export class FakeDrive {
  content: string | null = null;
  version = 0;
  calls: DriveCall[] = [];
  /** Responses returned (in order) before the fake handles a request itself. */
  inject: Injected[] = [];
  /** Called after each request is recorded, before handling; lets a test mutate state mid-flight. */
  onCall?: (call: DriveCall) => void;
  advance?: (ms: number) => void;
  latencyMs = 0;
  omitVersionHeader = false;

  constructor(content: string | null = null) {
    if (content !== null) {
      this.content = content;
      this.version = 1;
    }
  }

  get writes() {
    return this.calls.filter((c) => c.method !== "GET");
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const call: DriveCall = {
      method: req.method,
      url: new URL(req.url),
      headers: req.headers,
      body: await req.text(),
      signal: init?.signal ?? undefined,
    };
    this.calls.push(call);
    if (this.latencyMs) this.advance?.(this.latencyMs);
    this.onCall?.(call);

    const injected = this.inject.shift();
    if (injected) {
      if ("throw" in injected) throw injected.throw;
      return errorResponse(injected.status, injected.code ?? "INJECTED", injected.message ?? "injected", injected.headers);
    }

    if (req.headers.get("authorization") !== `Bearer ${API_KEY}`) {
      return errorResponse(401, "UNAUTHORIZED", "bad key");
    }
    const base = `/drive/libraries/${LIB}/files`;
    if (call.url.pathname === `${base}/edit` && req.method === "POST") return this.edit(call);
    if (call.url.pathname === `${base}/content` && req.method === "PUT") return this.put(call);
    if (call.url.pathname === `${base}/content` && req.method === "GET") return this.get(call);
    return errorResponse(404, "NOT_FOUND", `no route ${req.method} ${call.url.pathname}`);
  };

  private edit(call: DriveCall) {
    const { path, old_string, new_string } = JSON.parse(call.body);
    if (path !== PATH) return errorResponse(404, "FILE_NOT_FOUND", "wrong path");
    if (this.content === null) return errorResponse(404, "FILE_NOT_FOUND", "missing");
    const count = this.content.split(old_string).length - 1;
    if (count === 0) return errorResponse(409, "EDIT_NO_MATCH", "no match");
    if (count > 1) return errorResponse(409, "EDIT_NOT_UNIQUE", "not unique");
    this.content = this.content.replace(old_string, () => new_string);
    this.version++;
    return Response.json({ path, entry_version: this.version });
  }

  private async put(call: DriveCall) {
    if (call.url.searchParams.get("path") !== PATH) return errorResponse(400, "VALIDATION_ERROR", "wrong path");
    const sha = await sha256Hex(call.body);
    if (call.headers.get("x-drive-content-sha256") !== sha) return errorResponse(400, "HASH_MISMATCH", "hash");
    const expected = Number(call.url.searchParams.get("expected_entry_version"));
    const current = this.content === null ? 0 : this.version;
    if (expected !== current) return errorResponse(409, "VERSION_CONFLICT", "version");
    this.content = call.body;
    this.version++;
    return Response.json({ path: PATH, entry_version: this.version });
  }

  private get(call: DriveCall) {
    if (call.url.searchParams.get("path") !== PATH || this.content === null) {
      return errorResponse(404, "FILE_NOT_FOUND", "missing");
    }
    const headers: Record<string, string> = { "content-type": "text/markdown" };
    if (!this.omitVersionHeader) headers["x-drive-entry-version"] = String(this.version);
    return new Response(this.content, { headers });
  }
}

function errorResponse(status: number, code: string, message: string, headers: Record<string, string> = {}) {
  return Response.json({ error: { code, message } }, { status, headers });
}

export async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type KushiInjected =
  | { status: number; error?: string; message?: string; headers?: Record<string, string> }
  | { throw: Error };

export interface KushiCall {
  url: URL;
  headers: Headers;
  body: { heading?: string; text: string };
}

/**
 * In-memory stand-in for a Kushi server holding one note, following the
 * append contract of yurenju/kushi#204: append to the end of a heading's
 * section (adding the heading at the end of the file when missing, creating
 * the file when absent), deduplicated by Idempotency-Key.
 */
export class FakeKushi {
  content: string | null = null;
  calls: KushiCall[] = [];
  inject: KushiInjected[] = [];
  advance?: (ms: number) => void;
  latencyMs = 0;
  private replies = new Map<string, { status: number; body: unknown }>();

  constructor(content: string | null = null) {
    this.content = content;
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const call: KushiCall = { url: new URL(req.url), headers: req.headers, body: JSON.parse(await req.text()) };
    this.calls.push(call);
    if (this.latencyMs) this.advance?.(this.latencyMs);

    const injected = this.inject.shift();
    if (injected) {
      if ("throw" in injected) throw injected.throw;
      return Response.json(
        { error: injected.error ?? "injected", message: injected.message ?? "injected" },
        { status: injected.status, headers: injected.headers },
      );
    }

    if (req.headers.get("authorization") !== `Bearer ${KUSHI_KEY}`) return kushiError(401, "invalid_token");
    if (req.headers.get("kushi-api-version") !== "1") return kushiError(400, "unsupported_version");
    if (req.method !== "POST" || call.url.pathname !== `/api/vaults/${KUSHI_VAULT}/append`) {
      return kushiError(404, "not_found");
    }
    if (call.url.searchParams.get("path") !== KUSHI_PATH) return kushiError(403, "out_of_scope");

    const idem = req.headers.get("idempotency-key");
    const replay = idem === null ? undefined : this.replies.get(idem);
    if (replay) return Response.json(replay.body, { status: replay.status });

    const created = this.content === null;
    const headingAdded = this.append(call.body);
    const reply = { status: created ? 201 : 200, body: { version: 1, hash: "h", created, headingAdded } };
    if (idem !== null) this.replies.set(idem, reply);
    return Response.json(reply.body, { status: reply.status });
  };

  /** The lines of the note, for assertions. */
  get lines() {
    return (this.content ?? "").split("\n").filter((l) => l !== "");
  }

  private append({ heading, text }: { heading?: string; text: string }): boolean {
    const lines = this.content === null || this.content === "" ? [] : this.content.replace(/\n$/, "").split("\n");
    let headingAdded = false;
    if (heading === undefined) {
      lines.push(text);
    } else {
      const start = lines.indexOf(heading);
      if (start === -1) {
        lines.push(heading, text);
        headingAdded = true;
      } else {
        const level = heading.match(/^#+/)![0].length;
        let end = start + 1;
        while (end < lines.length) {
          const m = lines[end]!.match(/^(#+) /);
          if (m && m[1]!.length <= level) break;
          end++;
        }
        while (end > start + 1 && lines[end - 1] === "") end--;
        lines.splice(end, 0, text);
      }
    }
    this.content = lines.join("\n") + "\n";
    return headingAdded;
  }
}

function kushiError(status: number, error: string) {
  return Response.json({ error, message: error }, { status });
}

export function multipart(fields: Record<string, string>, boundary = "B") {
  let body = "";
  for (const [name, value] of Object.entries(fields)) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  return { body: body + `--${boundary}--\r\n`, contentType: `multipart/form-data; boundary=${boundary}` };
}

export interface RequestOptions {
  fields?: Record<string, string>;
  delivery?: string;
  trigger?: string;
  test?: boolean;
  timestamp?: string;
  version?: string;
  secret?: string;
  /** Override the computed signature; null omits the header. */
  signature?: string | null;
  /** Replace the body after signing. */
  tamperBody?: string;
  method?: string;
  url?: string;
}

export async function sign(secret: string, prefix: string, body: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(prefix + body));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function pebbleRequest(opts: RequestOptions = {}) {
  const fields = opts.fields ?? { recordedAt: "1794202320000", transcription: "明天記得把報價單寄給客戶。" };
  const { body, contentType } = multipart(fields);
  const delivery = opts.delivery ?? "dlv_1";
  const trigger = opts.trigger ?? "hold_and_talk";
  const timestamp = opts.timestamp ?? String(Math.floor(NOW_MS / 1000));
  const isTest = opts.test ?? false;
  const prefix = `v1\n${timestamp}\n${delivery}\n${trigger}\n${isTest ? "1" : "0"}\n`;
  const signature =
    opts.signature === undefined ? await sign(opts.secret ?? SECRET, prefix, body) : opts.signature;

  const headers: Record<string, string> = {
    "content-type": contentType,
    "x-index-webhook-version": opts.version ?? "1",
    "x-index-timestamp": timestamp,
    "x-index-delivery": delivery,
    "x-index-trigger": trigger,
  };
  if (isTest) headers["x-index-test"] = "true";
  if (signature !== null) headers["x-index-signature"] = signature;

  const method = opts.method ?? "POST";
  return new Request(opts.url ?? "https://pebble-relay.example.workers.dev/", {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : (opts.tamperBody ?? body),
  });
}

export interface Logged {
  level: "warn" | "error";
  data: Record<string, unknown>;
}

export function setup(opts: { drive?: FakeDrive; kushi?: FakeKushi; env?: Partial<Env> } = {}) {
  const clock = new FakeClock();
  const kv = new FakeKV();
  const drive = opts.drive ?? new FakeDrive(`${MARKER}\n`);
  drive.advance = (ms) => (clock.ms += ms);
  const kushi = opts.kushi ?? new FakeKushi();
  kushi.advance = (ms) => (clock.ms += ms);
  const logs: Logged[] = [];
  const deps: Deps = {
    fetch: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(`${KUSHI_ORIGIN}/`) ? kushi.fetch(input, init) : drive.fetch(input, init);
    },
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0.5,
    log: (level, data) => logs.push({ level, data }),
  };
  const env: Env = {
    WSPC_API_KEY: API_KEY,
    PEBBLE_SIGNING_SECRET: SECRET,
    WSPC_LIBRARY_ID: LIB,
    DESTINATION_PATH: PATH,
    TIMEZONE: "Asia/Tokyo",
    DELIVERIES: kv as unknown as KVNamespace,
    ...opts.env,
  };
  const relay = createRelay(deps);
  const send = async (req: Request | Promise<Request>) => {
    const res = await relay.fetch(await req, env);
    return { status: res.status, text: await res.text() };
  };
  return { clock, kv, drive, kushi, logs, env, send };
}
