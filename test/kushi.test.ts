import { describe, expect, it } from "vitest";
import type { Env } from "../src/relay";
import { BOTH, FakeKushi, KUSHI_ONLY, KUSHI_PATH, MARKER, NOW_MS, pebbleRequest, setup } from "./harness";

const fields = { recordedAt: "1794202320000", transcription: "  第一行\n第二行 " };
const ENTRY = "- 2026-11-09 14:32 第一行 第二行";

describe("writing to Kushi only", () => {
  it("appends the Entry under # records with the delivery id as Idempotency-Key", async () => {
    const { send, kushi, drive, kv } = setup({ env: KUSHI_ONLY });
    const res = await send(pebbleRequest({ delivery: "dlv_k1", fields }));
    expect(res).toEqual({ status: 200, text: "ok" });
    expect(kushi.content).toBe(`# records\n${ENTRY}\n`);

    expect(kushi.calls).toHaveLength(1);
    const call = kushi.calls[0]!;
    expect(call.url.toString()).toBe(
      `https://kushi.example.com/api/vaults/vault_TEST/append?path=${encodeURIComponent(KUSHI_PATH)}`,
    );
    expect(call.headers.get("authorization")).toBe("Bearer kushi_ik_test");
    expect(call.headers.get("kushi-api-version")).toBe("1");
    expect(call.headers.get("idempotency-key")).toBe("dlv_k1");
    expect(call.body).toEqual({ heading: "# records", text: ENTRY });

    expect(drive.calls).toHaveLength(0);
    expect(kv.touched).toBe(0);
  });
});

function writeFailedLogs(logs: { level: string; data: Record<string, unknown> }[]) {
  return logs.filter((l) => l.data.event === "write_failed").map((l) => l.data);
}

describe("Kushi heading", () => {
  it("appends to the end of an existing section, before the next heading", async () => {
    const kushi = new FakeKushi("# records\n- old\n\n# other\n- keep\n");
    const { send } = setup({ kushi, env: KUSHI_ONLY });
    await send(pebbleRequest({ fields }));
    expect(kushi.content).toBe(`# records\n- old\n${ENTRY}\n\n# other\n- keep\n`);
  });

  it("uses a configured KUSHI_HEADING", async () => {
    const { send, kushi } = setup({ env: { ...KUSHI_ONLY, KUSHI_HEADING: "## Pebble" } });
    await send(pebbleRequest({ fields }));
    expect(kushi.calls[0]!.body).toEqual({ heading: "## Pebble", text: ENTRY });
  });

  it("sends no heading when KUSHI_HEADING is empty, appending at the end of the note", async () => {
    const kushi = new FakeKushi("# records\n- old\n# other\n");
    const { send } = setup({ kushi, env: { ...KUSHI_ONLY, KUSHI_HEADING: "" } });
    const res = await send(pebbleRequest({ fields }));
    expect(res).toEqual({ status: 200, text: "ok" });
    expect(kushi.calls[0]!.body).toEqual({ text: ENTRY });
    expect(kushi.content).toBe(`# records\n- old\n# other\n${ENTRY}\n`);
  });

  it("ignores a trailing slash on KUSHI_ORIGIN", async () => {
    const { send, kushi } = setup({ env: { ...KUSHI_ONLY, KUSHI_ORIGIN: "https://kushi.example.com/" } });
    expect((await send(pebbleRequest({ fields }))).status).toBe(200);
    expect(kushi.calls[0]!.url.pathname).toBe("/api/vaults/vault_TEST/append");
  });
});

describe("writing to both Destinations", () => {
  it("writes the same Entry to WSPC and Kushi and answers ok", async () => {
    const { send, drive, kushi, kv } = setup({ env: BOTH });
    const res = await send(pebbleRequest({ delivery: "dlv_b", fields }));
    expect(res).toEqual({ status: 200, text: "ok" });
    expect(drive.content).toBe(`${ENTRY}\n${MARKER}\n`);
    expect(kushi.lines).toEqual(["# records", ENTRY]);
    expect(kv.store.has("delivery:dlv_b")).toBe(true);
  });

  it("answers ok, not duplicate, when WSPC already has the delivery but Kushi is configured", async () => {
    const { send, drive, kushi, kv } = setup({ env: BOTH });
    kv.store.set("delivery:dlv_b", "{}");
    const res = await send(pebbleRequest({ delivery: "dlv_b", fields }));
    expect(res).toEqual({ status: 200, text: "ok" });
    expect(drive.calls).toHaveLength(0);
    expect(kushi.calls).toHaveLength(1);
  });

  it("when Kushi keeps failing: 503, WSPC written and recorded; a resend adds only the Kushi line", async () => {
    const { send, drive, kushi, kv, logs, clock } = setup({ env: BOTH });
    kushi.inject = Array.from({ length: 30 }, () => ({ status: 500, error: "internal", message: "boom" }));
    const req = () => pebbleRequest({ delivery: "dlv_r", fields });

    expect(await send(req())).toEqual({ status: 503, text: "write failed" });
    expect(drive.content).toBe(`${ENTRY}\n${MARKER}\n`);
    expect(kv.store.has("delivery:dlv_r")).toBe(true);
    expect(kushi.content).toBeNull();
    expect(writeFailedLogs(logs)).toEqual([
      expect.objectContaining({ destination: "kushi", status: 500, code: "BUDGET_EXCEEDED", message: "boom", entry: ENTRY }),
    ]);
    expect(clock.ms - NOW_MS).toBeLessThanOrEqual(90_000);

    kushi.inject = [];
    clock.ms = NOW_MS;
    expect(await send(req())).toEqual({ status: 200, text: "ok" });
    expect(drive.content).toBe(`${ENTRY}\n${MARKER}\n`);
    expect(kushi.lines).toEqual(["# records", ENTRY]);
  });

  it("when WSPC fails and Kushi succeeds: 503; a resend adds only the WSPC line", async () => {
    const { send, drive, kushi, kv, logs } = setup({ env: BOTH });
    drive.inject = [{ status: 401, code: "UNAUTHORIZED", message: "bad key" }];
    const req = () => pebbleRequest({ delivery: "dlv_w", fields });

    expect(await send(req())).toEqual({ status: 503, text: "write failed" });
    expect(kushi.lines).toEqual(["# records", ENTRY]);
    expect(drive.content).toBe(`${MARKER}\n`);
    expect(kv.puts).toHaveLength(0);
    expect(writeFailedLogs(logs)).toEqual([expect.objectContaining({ destination: "wspc", status: 401, code: "UNAUTHORIZED" })]);

    expect(await send(req())).toEqual({ status: 200, text: "ok" });
    expect(drive.content).toBe(`${ENTRY}\n${MARKER}\n`);
    expect(kushi.calls).toHaveLength(2);
    expect(kushi.lines).toEqual(["# records", ENTRY]);
  });

  it("logs one write_failed per Destination when both fail", async () => {
    const { send, drive, kushi, logs } = setup({ env: BOTH });
    drive.inject = [{ status: 403, code: "FORBIDDEN" }];
    kushi.inject = [{ status: 403, error: "forbidden" }];
    expect((await send(pebbleRequest({ fields }))).status).toBe(503);
    expect(writeFailedLogs(logs).map((l) => l.destination).sort()).toEqual(["kushi", "wspc"]);
  });

  it("treats an invalid TIMEZONE as a failure of both Destinations", async () => {
    const { send, drive, kushi, logs } = setup({ env: { ...BOTH, TIMEZONE: "Mars/Olympus" } });
    expect(await send(pebbleRequest({ fields }))).toEqual({ status: 503, text: "write failed" });
    expect(drive.calls).toHaveLength(0);
    expect(kushi.calls).toHaveLength(0);
    expect(writeFailedLogs(logs)).toEqual([
      expect.objectContaining({ destination: "wspc", code: "INVALID_TIMEZONE", attempts: 0 }),
      expect.objectContaining({ destination: "kushi", code: "INVALID_TIMEZONE", attempts: 0 }),
    ]);
  });
});

describe("retrying Kushi writes", () => {
  it("honours Retry-After on 429, then succeeds", async () => {
    const { send, kushi, clock } = setup({ env: KUSHI_ONLY });
    kushi.inject = [{ status: 429, error: "rate_limited", headers: { "retry-after": "3" } }];
    expect(await send(pebbleRequest({ fields }))).toEqual({ status: 200, text: "ok" });
    expect(clock.sleeps).toEqual([3000]);
    expect(kushi.calls).toHaveLength(2);
    expect(kushi.lines).toEqual(["# records", ENTRY]);
  });

  it("uses exponential backoff on 429 without Retry-After", async () => {
    const { send, kushi, clock } = setup({ env: KUSHI_ONLY });
    kushi.inject = [{ status: 429 }];
    await send(pebbleRequest({ fields }));
    expect(clock.sleeps).toEqual([625]);
  });

  it.each([500, 502, 503, 504])("retries after %i with exponential backoff", async (status) => {
    const { send, kushi, clock } = setup({ env: KUSHI_ONLY });
    kushi.inject = [{ status }, { status }, { status }];
    expect(await send(pebbleRequest({ fields }))).toEqual({ status: 200, text: "ok" });
    expect(clock.sleeps).toEqual([625, 1125, 2125]);
  });

  it.each([
    ["a network error", () => new TypeError("fetch failed")],
    ["a timeout", () => new DOMException("The operation timed out.", "TimeoutError")],
  ])("retries after %s", async (_name, error) => {
    const { send, kushi, clock } = setup({ env: KUSHI_ONLY });
    kushi.inject = [{ throw: error() }];
    expect(await send(pebbleRequest({ fields }))).toEqual({ status: 200, text: "ok" });
    expect(clock.sleeps).toEqual([625]);
    expect(kushi.calls.length).toBe(2);
  });

  it("stops after 20 attempts, the same cap as WSPC", async () => {
    const { send, kushi, logs } = setup({ env: KUSHI_ONLY });
    kushi.inject = Array.from({ length: 30 }, () => ({ status: 429, error: "rate_limited", headers: { "retry-after": "0" } }));
    expect((await send(pebbleRequest({ fields }))).status).toBe(503);
    expect(kushi.calls).toHaveLength(20);
    expect(writeFailedLogs(logs)).toEqual([
      expect.objectContaining({ destination: "kushi", status: 429, code: "rate_limited", attempts: 20 }),
    ]);
  });

  it.each([
    ["401 invalid_token", { status: 401, error: "invalid_token", message: "revoked" }],
    ["403 out of scope", { status: 403, error: "forbidden", message: "out of scope" }],
    ["400", { status: 400, error: "invalid_heading", message: "bad heading" }],
    ["404", { status: 404, error: "not_found", message: "no vault" }],
    ["409", { status: 409, error: "is_directory", message: "dir" }],
    ["413", { status: 413, error: "too_large", message: "big" }],
  ])("gives up without retrying on %s and logs Kushi's error", async (_name, injected) => {
    const { send, kushi, clock, logs } = setup({ env: KUSHI_ONLY });
    kushi.inject = [injected];
    expect(await send(pebbleRequest({ delivery: "dlv_x", fields }))).toEqual({ status: 503, text: "write failed" });
    expect(kushi.calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
    expect(writeFailedLogs(logs)).toEqual([
      {
        event: "write_failed",
        destination: "kushi",
        delivery: "dlv_x",
        trigger: "hold_and_talk",
        recordedAt: "2026-11-09T05:32:00.000Z",
        status: injected.status,
        code: injected.error,
        message: injected.message,
        attempts: 1,
        elapsedMs: 0,
        transcript: fields.transcription,
        entry: ENTRY,
      },
    ]);
  });
});

describe("configuration", () => {
  it.each<[string, Partial<Env>]>([
    ["neither Destination", { ...KUSHI_ONLY, KUSHI_ORIGIN: undefined, KUSHI_VAULT_ID: undefined, KUSHI_PATH: undefined, KUSHI_INTEGRATION_KEY: undefined }],
    ["WSPC without its API key", { WSPC_API_KEY: undefined }],
    ["WSPC with an empty library id", { WSPC_LIBRARY_ID: "" }],
    ["Kushi without its key", { ...BOTH, KUSHI_INTEGRATION_KEY: undefined }],
    ["Kushi with only a path", { ...KUSHI_ONLY, KUSHI_ORIGIN: undefined, KUSHI_VAULT_ID: undefined, KUSHI_INTEGRATION_KEY: undefined }],
    ["only KUSHI_HEADING besides WSPC", { KUSHI_HEADING: "# records" }],
  ])("answers 503 and logs config_invalid for %s", async (_name, env) => {
    const { send, drive, kushi, kv, logs } = setup({ env });
    const res = await send(pebbleRequest({ fields }));
    expect(res.status).toBe(503);
    expect(drive.calls).toHaveLength(0);
    expect(kushi.calls).toHaveLength(0);
    expect(kv.touched).toBe(0);
    expect(logs).toEqual([{ level: "error", data: expect.objectContaining({ event: "config_invalid" }) }]);
  });

  it("names what is missing in the config_invalid log", async () => {
    const { send, logs } = setup({ env: { ...BOTH, KUSHI_VAULT_ID: undefined } });
    await send(pebbleRequest({ fields }));
    expect(logs[0]!.data.problems).toEqual(["kushi: missing KUSHI_VAULT_ID"]);
  });
});

describe("test events and empty transcripts", () => {
  it("answers test without touching either Destination", async () => {
    const { send, drive, kushi, kv } = setup({ env: BOTH });
    expect(await send(pebbleRequest({ test: true, fields: { test: "true" } }))).toEqual({ status: 200, text: "test" });
    expect(drive.calls).toHaveLength(0);
    expect(kushi.calls).toHaveLength(0);
    expect(kv.touched).toBe(0);
  });

  it("answers empty without touching either Destination", async () => {
    const { send, drive, kushi, kv } = setup({ env: BOTH });
    const res = await send(pebbleRequest({ fields: { recordedAt: "1794202320000", transcription: " \n " } }));
    expect(res).toEqual({ status: 200, text: "empty" });
    expect(drive.calls).toHaveLength(0);
    expect(kushi.calls).toHaveLength(0);
    expect(kv.touched).toBe(0);
  });
});
