# pebble-index-wspc

`pebble-relay`: a single-owner Cloudflare Worker that receives Pebble Index webhook requests
and appends each transcript as one Entry line to a fixed WSPC Drive file, a note in the owner's own
Kushi vault, or both.
Spec: [yurenju/pebble-index-wspc#19](https://github.com/yurenju/pebble-index-wspc/issues/19), Kushi Destination:
[yurenju/pebble-index-wspc#21](https://github.com/yurenju/pebble-index-wspc/issues/21); vocabulary in [CONTEXT.md](CONTEXT.md).

## Layout

- `src/index.ts` — Worker entry; wires real `fetch`, clock and `console` into the Relay.
- `src/relay.ts` — request flow: method/path, auth, Destination config, test events, parsing, WSPC dedup,
  writing to every configured Destination in parallel, logging.
- `src/auth.ts` — HMAC signature verification (webhook protocol version `1`).
- `src/entry.ts` — transcript normalisation and Entry formatting.
- `src/append.ts` — appending to the WSPC Drive Destination: edit / create / marker repair, retries and budgets.
- `src/kushi.ts` — appending to the Kushi Destination: one `POST append` under a heading, with
  `Idempotency-Key`, retries within the same budgets.

## Development

```bash
npm install
npm run typecheck
npm test
```

Tests drive the Worker's `fetch` handler with in-memory fakes of the WSPC Drive file and the Kushi
server, a fake KV namespace and a fake clock.

## Deploy

Run the setup wizard from the repo root:

```bash
scripts/setup.sh
```

It walks through Cloudflare login and choosing the Destinations (WSPC Drive, Kushi, or both), then
only the parts for those: for WSPC, creating the API key, choosing the file and a read-only preflight;
for Kushi, the server URL, an append-only integration key scoped to the one note (checked against
`GET /api/vaults`), the note path and heading. Then the KV namespace and git-ignored `wrangler.toml`,
`wrangler deploy`, the Worker secrets (offering to delete the secret of a Destination you dropped),
the Pebble app settings and a test event, and it ends with where to find `write_failed` logs. Re-run
it to add or drop a Destination or replace a key; it offers current values as defaults.

By hand instead: copy `wrangler.example.toml` to `wrangler.toml`, fill in the KV namespace id and the
`[vars]`, deleting the lines of a Destination you don't use (a half-configured Destination makes
every request fail with 503 and a `config_invalid` log), then set the secrets of the Destinations you
use and deploy:

```bash
npx wrangler secret put PEBBLE_SIGNING_SECRET
```

```bash
npx wrangler secret put WSPC_API_KEY
```

```bash
npx wrangler secret put KUSHI_INTEGRATION_KEY
```

```bash
npx wrangler deploy
```
