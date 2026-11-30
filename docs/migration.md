# Migrating a Deno KV database to a Cloudflare Durable Object

Read the README limitations first. This guide assumes a single database and a brief write freeze.

Prerequisites: Deno, Node 22.12+ (for wrangler), a Cloudflare account, this repo checked out.

## 1. Scan your code

```sh
deno run --allow-read --unstable-kv cli/main.ts scan ./my-app
deno run --allow-read --unstable-kv cli/main.ts scan ./my-app --json
```

If it reports `Deno.cron`, it also prints the `triggers.crons` entries for `wrangler.jsonc` (or run `deno run --allow-read cli/main.ts cron extract <entry>`); read its warnings, which flag schedules Cloudflare may read differently ([docs/cron.md](cron.md)). `watch` works as is from a Worker (limits in [COMPAT.md](../COMPAT.md#watch)). `enqueue` works as is; a `listenQueue` handler moves into `onQueue(value, kv)` of a `KvPortDO` subclass (see README). Messages still queued in Deno are not exported, so let the queue drain before the export.

## 2. Deploy the Worker

Copy `examples/worker/` as a starting point. It needs the binding and the SQLite migration:

```jsonc
{
  "durable_objects": { "bindings": [{ "name": "KVPORT", "class_name": "KvPortDO" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["KvPortDO"] }]
}
```

Set the admin secret (at least 32 characters; shorter and the admin routes stay at 404):

```sh
export KVPORT_ADMIN_TOKEN="$(openssl rand -hex 32)"   # keep it in this shell only; the CLI reads it from here
npx wrangler deploy
printf %s "$KVPORT_ADMIN_TOKEN" | npx wrangler secret put KVPORT_ADMIN_TOKEN
```

## 3. Cutover checklist

1. [ ] Freeze writes to the source database (stop the app or switch it to read-only). `export` pages through `list`; it is not a snapshot.
2. [ ] Export:
   ```sh
   # local file
   deno run -A --unstable-kv cli/main.ts export ./data.kv -o out.ndjson
   # managed Deno KV from your machine
   export DENO_KV_ACCESS_TOKEN=<token>
   deno run -A --unstable-kv cli/main.ts export "https://api.deno.com/v2/databases/<id>/connect" -o out.ndjson
   ```
   The last form is documented by Deno but untested here. The summary is printed on stderr; the file is created with mode 0600.
3. [ ] Dry run: `deno run -A --unstable-kv cli/main.ts import out.ndjson --url https://<worker>/ --dry-run`
4. [ ] Import (token only from the environment):
   ```sh
   export KVPORT_ADMIN_TOKEN=<value set in step 2>
   deno run -A --unstable-kv cli/main.ts import out.ndjson --url https://<worker>/ [--db default] [--batch 500]
   ```
   Import upserts unconditionally and assigns new versionstamps. TTLs are not carried.
5. [ ] Verify:
   ```sh
   deno run -A --unstable-kv cli/main.ts verify out.ndjson --url https://<worker>/
   ```
   Exit 0 means the count and SHA-256 of the whole Durable Object equal those of the file. Any extra key in the target, or an export made with `--prefix`, is a mismatch.
6. [ ] Switch the code: `Deno.openKv()` becomes `openKv(env.KVPORT)` (named database: `openKv(env.KVPORT, "name")`). Move the `listenQueue` handler into `onQueue`; `watch` stays; `Deno.cron(...)` becomes `cron.register(...)` with the same arguments, `scheduled: cron.dispatch` goes into the default export, and the extracted `triggers.crons` into `wrangler.jsonc`. Stop the Deno Deploy crons at cutover so a job does not run on both sides.
7. [ ] Smoke test the app against the Worker, including one `atomic().check()` path.
8. [ ] Keep `out.ndjson` somewhere safe (it holds all your data; treat it as a secret).
9. [ ] Remove the admin secret: `npx wrangler secret delete KVPORT_ADMIN_TOKEN`.

You can also verify against the source directly: `verify out.ndjson --source ./data.kv` checks the file against the original.

## Rollback

Nothing in the source is modified by export, so rollback is a code change:

1. Point the app back at `Deno.openKv(...)`.
2. If writes happened on the Worker after cutover, they are not in the old database. Export from the Worker side is not provided by kvport; in that case write a short script that reads with `kv.list` and writes to Deno KV, or accept the loss window. Decide this before you cut over, not after.
3. If you only need to retry the import, re-run steps 3 to 5. Import overwrites, so repeating it is safe for the same file.

Deno Deploy itself is scheduled to shut down roughly six months after 2026-10-09 ([deno.com/blog/cloudflare](https://deno.com/blog/cloudflare)), so a rollback to Deploy has a deadline.
