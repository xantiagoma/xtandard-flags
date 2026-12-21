# Storage

`@xtandard/flags` uses a pluggable storage layer. The base contract is intentionally minimal — four async methods — so anything from Redis to a database to an in-memory map satisfies it.

---

## The `FlagsStorage` Contract

```ts
import type { FlagsStorage } from "@xtandard/flags";

interface FlagsStorage {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<void>;
  removeItem(key: string): Promise<void>;
  getKeys(prefix: string): Promise<string[]>;
}
```

All values are JSON-serializable. `getItem` returns `null` (not `undefined`) for missing keys. `getKeys` returns all keys that start with the given prefix.

### Optional Capabilities

Adapters may implement additional interfaces that the core feature-detects at runtime:

| Interface                    | Extra method                                                | Used for                                                |
| ---------------------------- | ----------------------------------------------------------- | ------------------------------------------------------- |
| `WatchableFlagsStorage`      | `watch(prefix, callback): Promise<() => void>`              | Push-based snapshot refresh in the OpenFeature provider |
| `CompareAndSwapFlagsStorage` | `compareAndSwap({ key, expected, next }): Promise<boolean>` | Optimistic concurrency                                  |
| `TransactionalFlagsStorage`  | `transaction<T>(callback): Promise<T>`                      | Deprecated: no adapter implements it (type kept)        |

The drivers come from `@xtandard/kit`, the shared building blocks of the xtandard products. Which
adapter has which capability:

| Adapter                                    | `watch`         | `compareAndSwap`       |
| ------------------------------------------ | --------------- | ---------------------- |
| memory, Redis / RedisJSON                  | ✓               | ✓                      |
| file                                       | ✓ (`fs.watch`)  | ✓ (within one process) |
| Postgres, Drizzle, MongoDB, SQLite, libSQL | via `withWatch` | ✓                      |
| unstorage, Cloudflare KV                   | via `withWatch` | —                      |

`compareAndSwap` compares structurally (object key order is ignored), and values are written as
canonical JSON; rows written by earlier releases still read, list and swap.

Feature-detection helpers are exported from `@xtandard/flags`:

```ts
import { isWatchable, isTransactional, isCompareAndSwap } from "@xtandard/flags";

if (isWatchable(storage)) {
  const off = await storage.watch("flags/", (event) => console.log(event));
}
```

---

## Official Adapters

### Memory — `@xtandard/flags/storage/memory`

Zero dependencies. Values are deep-cloned on every read and write so mutations to returned objects do not affect stored state. Implements `WatchableFlagsStorage` with microtask-scheduled callbacks, and `compareAndSwap`.

```ts
import { createMemoryStorage } from "@xtandard/flags/storage/memory";

const storage = createMemoryStorage();

// Optionally seed with initial data:
const seeded = createMemoryStorage({
  initial: {
    "flags/projects": ["default"],
  },
});
```

**Options:**

| Option    | Type                      | Description                       |
| --------- | ------------------------- | --------------------------------- |
| `initial` | `Record<string, unknown>` | Optional seed data (key → value). |

**Notes:** Not persistent across restarts. Ideal for tests and local development.

---

### File — `@xtandard/flags/storage/file`

Zero external dependencies (uses `node:fs/promises`). Each key is stored as a pretty-printed `.json` file, mirroring the slash-delimited key layout as a nested directory tree. Implements `WatchableFlagsStorage` via `fs.watch` on the base directory. Each key segment is encoded as a file name that stays distinct on case-insensitive file systems (macOS's and Windows' defaults): an uppercase letter becomes `^` + the lowercase letter (`Acme` → `^acme`), and characters outside `[a-z0-9._~!@,=+-]` become `%XX`. An empty segment (`a//b`) is a lone `%`, so it stays a distinct key. Lowercase keys (`flags/default/production/…`) map to themselves. Writes go to a temporary file that is renamed into place, so a crash never leaves a half-written value, and `compareAndSwap` is serialized per key within one process (several processes sharing one directory need a database adapter).

Files written before the encoding (`flags/MyProject/…`) are still read and listed (`legacy: "read-through"`, the default), and are replaced by their encoded name on the next write or remove. To convert a whole tree at once, run `migrateFileStorage({ dir })` (exported from this subpath; idempotent, run it with no writer). Pass `legacy: "ignore"` to skip legacy files entirely.

```ts
import { createFileStorage } from "@xtandard/flags/storage/file";

const storage = createFileStorage({ dir: "./data/flags" });
```

**Options:**

| Option   | Type                                       | Description                                                 |
| -------- | ------------------------------------------ | ----------------------------------------------------------- |
| `dir`    | `string`                                   | Base directory. Created on demand.                          |
| `legacy` | `"read-through"` \| `"warn"` \| `"ignore"` | Files in the pre-encoding layout. Default `"read-through"`. |

**Key layout on disk:**

```
./data/flags/
  flags/
    default/
      production/
        active_version.json
        draft.json
        snapshots/
          v1.json
          v2.json
        audit/
          v1.json
```

**Notes:** `watch` is best-effort; recursive watch support varies by platform. Useful for GitOps workflows where the data directory lives in version control.

---

### Redis — `@xtandard/flags/storage/redis`

Requires `redis` (node-redis v4 or v5) as a peer dependency. Lazy connection: the client connects on the first operation. Uses non-blocking `SCAN` cursors for `getKeys` (never `KEYS`). Implements `WatchableFlagsStorage` via Redis keyspace notifications.

```ts
import { createRedisStorage } from "@xtandard/flags/storage/redis";

// Connect by URL:
const storage = createRedisStorage({
  url: "redis://localhost:6379",
  prefix: "myapp:flags:source",
});

// Or pass a pre-connected client:
import { createClient } from "redis";
const client = createClient({ url: process.env.REDIS_URL });
await client.connect();

const storage = createRedisStorage({ client, prefix: "myapp:flags" });

// Disconnect when done:
await storage.close();
```

**Options:**

| Option   | Type              | Description                                                                                      |
| -------- | ----------------- | ------------------------------------------------------------------------------------------------ |
| `url`    | `string`          | Redis connection URL. Used when no `client` is provided.                                         |
| `client` | `RedisClientType` | Pre-constructed node-redis client.                                                               |
| `prefix` | `string`          | Namespace prepended to every key with a `:` separator. Stripped from keys returned by `getKeys`. |

The adapter exposes a `close()` method that disconnects the client it created. If you supplied a `client`, `close()` is a no-op and you manage the connection yourself.

**Watch prerequisite:** Redis must be configured with keyspace notifications that cover generic and string events. The minimum recommended setting:

```
notify-keyspace-events KEA
```

Without this, `watch` calls will silently receive no events and the provider falls back to polling only.

**Values are plain strings containing JSON — by design.** Every value (snapshot, draft, audit log) is read/written as a whole document, so `SET`/`GET` is the natural, atomic mapping. If you want the stored data to be **queryable** inside Redis, use the JSON variant below.

#### `createRedisJSONStorage` — native RedisJSON documents

Same options, plumbing (lazy connect, `SCAN`, keyspace-notification `watch`, `close`), and behavior — but values are stored with `JSON.SET`/`JSON.GET` as native JSON documents, so snapshots/drafts are queryable with JSONPath and indexable with RediSearch:

```ts
import { createRedisJSONStorage } from "@xtandard/flags/storage/redis";

const storage = createRedisJSONStorage({ url: process.env.REDIS_URL, prefix: "myapp:flags" });
```

```
# then, in redis-cli — query a published snapshot directly:
JSON.GET myapp:flags:flags/default/production/snapshots/v1 $.flags.new-checkout.enabled
# → [true]
```

**Requirements & caveats:**

- The **server** needs the JSON module: built into **Redis 8**, or Redis Stack / `redisjson` loaded. (The client side is free — node-redis bundles the `json.*` commands.)
- **Never point both variants at the same keys** — a string value and a RedisJSON value are different Redis types; reading one with the other fails with `WRONGTYPE`. Migrating an existing deployment means a fresh prefix (or re-publishing).
- `watch` works the same; `KEA` covers the module events RedisJSON writes emit (e.g. `json.set`).

---

### Unstorage — `@xtandard/flags/storage/unstorage`

Wraps any [unstorage](https://unstorage.unjs.io) `Storage` instance. You choose and configure the unstorage driver; this adapter normalises its API to `FlagsStorage`. No built-in `watch` — wrap it with [`withWatch`](#change-notifications-withwatch) if you have a change source, or use the Redis/file adapter for out-of-the-box push notifications. unstorage normalizes keys lossily (it cuts at `?` and treats `\` and `:` as separators), so the adapter escapes `%`, `?`, `\` and `:` before handing keys over and reverses it when listing: keys round-trip exactly. File-system unstorage drivers inherit their file system's case sensitivity; prefer the file adapter, which encodes case.

```ts
import { createUnstorageStorage } from "@xtandard/flags/storage/unstorage";
import { createStorage } from "unstorage";
import redisDriver from "unstorage/drivers/redis";

const storage = createUnstorageStorage({
  storage: createStorage({
    driver: redisDriver({ url: process.env.REDIS_URL }),
  }),
});
```

**Options:**

| Option    | Type      | Description                                                  |
| --------- | --------- | ------------------------------------------------------------ |
| `storage` | `Storage` | A pre-constructed unstorage `Storage` instance (any driver). |

**Notes:** unstorage normalizes key separators to `:` internally. The adapter converts them back to `/` so callers always see the keys they wrote. The `unstorage` package must be installed as a peer dependency.

---

## Source vs Runtime Guidance

| Mode           | Source              | Runtime              | When to use                       |
| -------------- | ------------------- | -------------------- | --------------------------------- |
| **Simple**     | any                 | same (default)       | Local dev, all-in-one single node |
| **Dev**        | memory              | memory               | Tests, in-process experiments     |
| **Production** | Redis source prefix | Redis runtime prefix | Separate stores for isolation     |
| **GitOps**     | file storage        | file or Redis        | Draft files in VCS, CI publishes  |

For production, separate the two stores so the runtime store (read by every application instance) is not in the same logical namespace as the admin draft and audit data. Using separate Redis prefixes (`myapp:flags:source` and `myapp:flags:runtime`) achieves this without needing two Redis clusters.

---

## Implementing a Custom Adapter

Any object that satisfies the `FlagsStorage` interface works:

```ts
import type { FlagsStorage } from "@xtandard/flags";

const myStorage: FlagsStorage = {
  async getItem<T>(key: string): Promise<T | null> {
    const row = await db.query("SELECT value FROM flags WHERE key = ?", [key]);
    return row ? (JSON.parse(row.value) as T) : null;
  },
  async setItem<T>(key: string, value: T): Promise<void> {
    await db.query(
      "INSERT INTO flags (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = ?",
      [key, JSON.stringify(value), JSON.stringify(value)],
    );
  },
  async removeItem(key: string): Promise<void> {
    await db.query("DELETE FROM flags WHERE key = ?", [key]);
  },
  async getKeys(prefix: string): Promise<string[]> {
    const rows = await db.query("SELECT key FROM flags WHERE key LIKE ?", [`${prefix}%`]);
    return rows.map((r) => r.key);
  },
};
```

To opt into watch support, implement `WatchableFlagsStorage`:

```ts
import type { WatchableFlagsStorage, StorageChangeEvent } from "@xtandard/flags";

const watchableStorage: WatchableFlagsStorage = {
  ...myStorage,
  async watch(prefix: string, callback: (event: StorageChangeEvent) => void): Promise<() => void> {
    const sub = myPubSub.subscribe(`flags-changes:${prefix}`, (msg) => {
      callback({ type: msg.type, key: msg.key });
    });
    return () => sub.unsubscribe();
  },
};
```

## Postgres (`@xtandard/flags/storage/postgres`)

Peer dep: `pg` (or pass any client exposing `query(text, params)` — including
[PGlite](https://pglite.dev) for a zero-infra embedded Postgres).

```ts
import { createPostgresStorage } from "@xtandard/flags/storage/postgres";

// Lazily creates a pg Pool:
const storage = createPostgresStorage({ connectionString: process.env.DATABASE_URL! });

// …or pass your own client / PGlite (great for tests, no server needed):
import { PGlite } from "@electric-sql/pglite";
const storage = createPostgresStorage({ client: new PGlite(), table: "xtandard_flags" });
```

Data lives in one table `key text PRIMARY KEY, value jsonb` (auto-created on first
use). `table` defaults to `xtandard_flags` and is validated as a safe identifier.

## Drizzle (`@xtandard/flags/storage/drizzle`)

Peer dep: `drizzle-orm` (supports `0.44`/`0.45` **and** the `1.0` beta — the
factories return the dialect-agnostic `DrizzleKvTable` rather than a
version-specific inferred type, so they stay portable across `drizzle-orm`
versions). Use this instead of the Postgres adapter when you already use Drizzle
and want the flags table to live in **your schema + migrations** (not
auto-created via `CREATE TABLE`) and to **reuse your existing connection** (the
adapter never opens or closes a pool). Works with Postgres, MySQL, and SQLite
Drizzle databases — the upsert dialect is detected at runtime.

**1. Declare the table** with the matching factory and add it to your schema so
`drizzle-kit` generates the migration:

```ts
// schema.ts — pick the factory for your dialect:
import { pgFlagsTable } from "@xtandard/flags/drizzle/pg"; // key text PK, value jsonb
// import { mysqlFlagsTable } from "@xtandard/flags/drizzle/mysql";  // key varchar PK, value json
// import { sqliteFlagsTable } from "@xtandard/flags/drizzle/sqlite"; // key text PK, value text(json)

export const flagsKv = pgFlagsTable("flags_kv");
```

Each factory takes optional `extraColumns()` / `extraIndexes(table)` (mirroring
`drizzle-audit`), plus `schema` (pg) / `keyLength` (mysql).

On MySQL the `key` column is `varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`:
MySQL's default collation (`utf8mb4_0900_ai_ci`) is case- and accent-insensitive, so keys
like `flags/Acme/…` and `flags/acme/…` would be the same row. **Tables created before
this** (with the default collation) need a one-off migration (adjust the length if you
set `keyLength`):

```sql
ALTER TABLE flags_kv
  MODIFY `key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
```

If two keys already collided, the table holds only one of them (the last write); the
`ALTER` doesn't bring the other back.

`utf8mb4_bin` is a **PAD SPACE** collation: it ignores trailing spaces, so `"flags/a "` and
`"flags/a"` are the same primary key. The adapter guards every operation: reads, removes and swaps
match keys byte-exactly, and a write whose key differs from a stored one only by trailing spaces
throws `KeyCollisionError` (exported from `@xtandard/flags/storage/drizzle`) instead of overwriting
it. New tables can opt into a NO PAD collation with `mysqlFlagsTable("flags_kv", { keyCollation:
"utf8mb4_0900_bin" })` (MySQL 8.0+; `"utf8mb4_nopad_bin"` on MariaDB). Existing tables can migrate
in place:

```sql
ALTER TABLE flags_kv
  MODIFY `key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL;
```

**2. Build the storage** over your existing `db`:

```ts
import { createDrizzleStorage } from "@xtandard/flags/storage/drizzle";
import { flagsKv } from "./schema.ts";

const storage = createDrizzleStorage({ db, table: flagsKv }); // `db` = your Drizzle instance
```

By default each operation runs on `db` as one auto-commit statement. Pass **`run`** to route every
operation (`getItem`, `setItem`, `compareAndSwap`…) through your own runner instead. Each operation
is one `run(fn)` call, and all its statements run on the `db` your runner passes to `fn`: a
transaction that sets session settings first (`SET LOCAL`, `set_config(…, true)`), a read-replica
router, a retry wrapper. `db` is then only read for the dialect.

```ts
import { sql } from "drizzle-orm";

const storage = createDrizzleStorage({
  db,
  table: flagsKv,
  run: (fn) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.scope', 'global', true)`); // = SET LOCAL
      return fn(tx);
    }),
});
```

A runner you already have fits as is: `run: withScope`, where
`withScope<T>(fn: (tx: Tx) => Promise<T>): Promise<T>`.

The Drizzle adapter has **no built-in `watch`** — change notifications are
composable and adapter-agnostic. See [Change notifications](#change-notifications-withwatch)
below to add `watch` from any source (Postgres `LISTEN`/`NOTIFY`, an ORM
write-hook, Redis pub/sub, …). Without it, the runtime provider polls
(`refreshIntervalMs`) — fine for the **source** plane.

### Postgres row-level security (RLS)

If your app turns on RLS for every table and scopes rows by tenant settings set per transaction
(`SET LOCAL` / `set_config`), treat the flags table as a **global** table. It holds flag
configuration, not tenant data, and the OpenFeature provider reads it from a background refresh
that has no tenant. Without [`run`](#drizzle-xtandardflagsstoragedrizzle), the adapter runs each
operation as one auto-commit statement on the `db` you pass, so it sets none of your session
settings.

> **Warning:** With RLS enabled on `flags_kv` and **no policy** for the role the storage runs as, Postgres
> denies by default, and most of it is silent:
>
> - `SELECT` returns zero rows. The panel shows no projects, and the OpenFeature provider finds no
>   snapshot and serves your code defaults without raising an error.
> - `UPDATE` and `DELETE` match zero rows, so saves and publishes report a conflict or do nothing.
> - `INSERT` fails with `new row violates row-level security policy for table "flags_kv"`.
>
> The table owner bypasses RLS unless the table has `FORCE ROW LEVEL SECURITY`. So it can work in
> development, where you connect as the owner, and break in production under the app role.

Either leave RLS off for `flags_kv`, or give it a policy that lets every row through. Add this in
one of your migrations (e.g. `drizzle-kit generate --custom`); replace `app_user` with the role your
app connects as:

```sql
-- flags_kv is global: no tenant scoping.
ALTER TABLE flags_kv ENABLE ROW LEVEL SECURITY; -- only if your setup requires RLS everywhere
CREATE POLICY flags_kv_global ON flags_kv
  FOR ALL TO app_user
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON flags_kv TO app_user;

-- Optional: a process that only evaluates flags (the OpenFeature provider only reads) can use a
-- read-only role.
CREATE POLICY flags_kv_global_read ON flags_kv FOR SELECT TO app_readonly USING (true);
GRANT SELECT ON flags_kv TO app_readonly;
```

Then pass a `db` that does not inject tenant settings: the plain `drizzle(pool)`, or your ORM
wrapper's unscoped/global path. If a wrapper hides Drizzle's `db.dialect`, pass `dialect: "pg"`. If
every query must go through your runner (your policies read a setting such as `app.scope`, or the
app role may only touch tables inside it), pass that runner as `run`. Each operation then runs in
one transaction with your settings, and the policy can check them instead of `true`. Either way the
adapter keeps no session state, so any pool works, PgBouncer transaction mode included.
To check, connect as the app role with no tenant settings: `SELECT count(*) FROM flags_kv;` should
return every row.

## Change notifications (`withWatch`)

Some adapters detect their own changes and implement `watch`; the rest need a
change signal supplied. `watch` drives **push-based snapshot refresh** in the
runtime provider — **without it the provider polls** every `refreshIntervalMs`
(fine for the source plane, which is off the evaluation path).

| Adapter                                                              | Built-in `watch`? | How                                                   |
| -------------------------------------------------------------------- | ----------------- | ----------------------------------------------------- |
| memory                                                               | ✅ yes            | microtask callbacks                                   |
| file                                                                 | ✅ yes            | `fs.watch`                                            |
| redis                                                                | ✅ yes            | keyspace notifications (`notify-keyspace-events KEA`) |
| postgres, drizzle, mongodb, sqlite, libsql, unstorage, cloudflare-kv | ❌ no             | wrap with `withWatch` (below)                         |

`watch` is **orthogonal** to which storage you use, so it's a composable wrapper
rather than an adapter option. `withWatch(storage, subscribe)` returns a
`WatchableFlagsStorage` that delegates all reads/writes to `storage` and drives
`watch` from whatever change source **you** provide.

> **`withWatch` does not detect writes by itself** — it needs a real change
> signal you plug in (a Postgres `NOTIFY`, an ORM write-hook, a Redis message, a
> websocket, …). If a backend has no change feed to subscribe to (e.g. Cloudflare
> KV), there's nothing to wire and it stays polling-only.

You _can_ wrap an already-watchable adapter (memory/file/redis) — reads/writes
still delegate — but the wrapper's `watch` **replaces** the adapter's built-in
one (your source wins; there's no double-subscription). Normally you'd only wrap
adapters that lack `watch`; wrap a watchable one only to deliberately swap its
signal (e.g. drive redis storage off your app's own pub/sub instead of keyspace
notifications).

```ts
import { withWatch } from "@xtandard/flags";

// Bring your own source — an ORM write-hook, Redis pub/sub, a websocket, an
// EventEmitter. Call notify(changedKey?) on each change; return an unsubscribe.
const storage = withWatch(base, (notify) => {
  const sub = redis.subscribe("flag-changes", (msg) => notify(msg.key));
  return () => sub.unsubscribe();
});
```

`notify(key?)` filters by the watched prefix; a call with no key is delivered as
a change to the prefix itself (enough to trigger a refresh). Because the source
is yours, this works for **any** dialect (MySQL/SQLite included) using whatever
signal your stack already emits (e.g. an ORM's `onInsert`/`onUpdate`/`onDelete`
hooks).

### Built-in helper: Postgres `LISTEN`/`NOTIFY`

`pgListenNotify(client, channel?)` returns a ready-made source. You own the
trigger (added via your migrations — the adapters issue no DDL) that `pg_notify`s
the channel with the changed key:

```sql
-- migration (yours): notify "xtandard_flags" with the key on every change
CREATE FUNCTION flags_kv_notify() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('xtandard_flags', COALESCE(NEW.key, OLD.key));
  RETURN NULL;
END; $$ LANGUAGE plpgsql;

CREATE TRIGGER flags_kv_notify_trg
  AFTER INSERT OR UPDATE OR DELETE ON flags_kv
  FOR EACH ROW EXECUTE FUNCTION flags_kv_notify();
```

```ts
import { withWatch, pgListenNotify } from "@xtandard/flags";
import { Client } from "pg";

const listener = new Client({ connectionString: process.env.DATABASE_URL });
await listener.connect(); // a dedicated Client — a pooled connection won't do

const storage = withWatch(
  createDrizzleStorage({ db, table: flagsKv }), // or createPostgresStorage(...)
  pgListenNotify(listener, "xtandard_flags"),
);
```

## MongoDB (`@xtandard/flags/storage/mongodb`)

Peer dep: `mongodb`.

```ts
import { createMongoStorage } from "@xtandard/flags/storage/mongodb";

const storage = createMongoStorage({
  url: process.env.MONGO_URL!,
  dbName: "xtandard_flags", // default
  collectionName: "flags_kv", // default
});
// …or pass a connected MongoClient via { client }.
```

Documents are `{ _id: <key>, value: <any> }`. No built-in `watch` (change streams
require a replica set); the provider's polling refresh covers updates, or wrap
with [`withWatch`](#change-notifications-withwatch) driven by a change stream.

## unstorage driver ecosystem (`@xtandard/flags/storage/unstorage`)

The unstorage adapter bridges **any** [unstorage driver](https://unstorage.unjs.io/drivers)
into `FlagsStorage` — so you get dozens of backends for free without a dedicated
adapter:

| Driver                                      | Use case                              |
| ------------------------------------------- | ------------------------------------- |
| `unstorage/drivers/upstash`                 | Upstash Redis (serverless / edge)     |
| `unstorage/drivers/vercel-kv`               | Vercel KV                             |
| `unstorage/drivers/cloudflare-kv-binding`   | Cloudflare Workers KV                 |
| `unstorage/drivers/s3`                      | AWS S3 / R2                           |
| `unstorage/drivers/github`                  | GitOps: read flags from a GitHub repo |
| `unstorage/drivers/netlify-blobs`           | Netlify Blobs                         |
| `unstorage/drivers/fs` / `memory` / `redis` | filesystem / memory / Redis           |

```ts
import { createUnstorageStorage } from "@xtandard/flags/storage/unstorage";
import { createStorage } from "unstorage";
import upstash from "unstorage/drivers/upstash";

const storage = createUnstorageStorage({
  storage: createStorage({
    driver: upstash({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    }),
  }),
});
```

A common production pattern: GitHub/file as **source** storage (GitOps, reviewable)
and Upstash/Redis as **runtime** storage (fast edge reads).

## SQLite (`@xtandard/flags/storage/sqlite`) — Bun only

Zero dependencies, backed by `bun:sqlite`. Great for single-node deployments and
local persistence; for multi-node runtimes prefer Redis/Postgres. Requires the
**Bun** runtime (the module is external to the bundle and only resolves under Bun).

```ts
import { createSqliteStorage } from "@xtandard/flags/storage/sqlite";

const storage = createSqliteStorage({ path: "./flags.sqlite" }); // or ":memory:"
// …or pass an existing bun:sqlite Database via { database }.
```

Stored in one table `key TEXT PRIMARY KEY, value TEXT` (auto-created). `table`
defaults to `xtandard_flags`. Standalone/CLI driver: `SOURCE_STORAGE_DRIVER=sqlite`
with `SOURCE_SQLITE_PATH` (run the standalone/CLI under Bun).

## libSQL / Turso (`@xtandard/flags/storage/libsql`)

The SQLite dialect, but against a **remote, replicated, edge-distributed**
database — [Turso](https://turso.tech) / [libSQL](https://github.com/tursodatabase/libsql).
Runs anywhere (Node, Bun, Deno, edge), unlike the Bun-only `bun:sqlite` adapter.
Optional peer dependency: [`@libsql/client`](https://www.npmjs.com/package/@libsql/client).

```ts
import { createLibsqlStorage } from "@xtandard/flags/storage/libsql";

// Turso (remote, with replicas at the edge):
const storage = createLibsqlStorage({
  url: process.env.TURSO_DATABASE_URL!, // libsql://<db>-<org>.turso.io
  authToken: process.env.TURSO_AUTH_TOKEN!,
});

// …or a local file / embedded replica / in-memory:
// createLibsqlStorage({ url: "file:flags.db" });
// createLibsqlStorage({ url: ":memory:" });
// …or pass a pre-constructed client via { client }.
```

One table `key TEXT PRIMARY KEY, value TEXT` (auto-created); `table` defaults to
`xtandard_flags`. Connection is lazy and shared. Call `storage.close()` on shutdown.
A great fit for **runtime storage on the edge**: snapshots replicate close to your
workers, and the provider still serves last-known-good from memory if libSQL blips.

## Cloudflare Workers KV (`@xtandard/flags/storage/cloudflare-kv`)

Wraps a Workers **KV namespace binding** (`env.MY_KV`). **No npm peer dependency** —
the binding is provided by the runtime, so the adapter only needs its structural
type. Works in production Workers, in `wrangler dev` / [Miniflare](https://miniflare.dev)
locally, and against any object satisfying the small `KVNamespaceLike` surface in tests.

```ts
import { createCloudflareKvStorage } from "@xtandard/flags/storage/cloudflare-kv";

export default {
  async fetch(req: Request, env: { FLAGS: KVNamespace }) {
    const storage = createCloudflareKvStorage({ namespace: env.FLAGS, prefix: "runtime" });
    // mount the panel, or build an OpenFeature provider over `storage`
  },
};
```

`prefix` namespaces every key (joined with `:`) and is stripped from `getKeys`,
so several deployments can share one namespace. `getKeys` pages through KV's
cursor automatically. KV is eventually consistent — ideal for read-mostly compiled
snapshots loaded once into memory; prefer Redis/libSQL for the write-heavy
**source** store if you publish frequently from multiple regions.

## Choosing a backend

| Backend        | Adapter                                    | Runtime    | Best for                                                                               |
| -------------- | ------------------------------------------ | ---------- | -------------------------------------------------------------------------------------- |
| Memory         | `storage/memory`                           | any        | tests, single-process experiments                                                      |
| File           | `storage/file`                             | any        | local dev, GitOps drafts in VCS                                                        |
| Redis          | `storage/redis`                            | any        | multi-node, push-based refresh (`watch`)                                               |
| Redis (JSON)   | `storage/redis` (`createRedisJSONStorage`) | any        | same, plus JSONPath/RediSearch-queryable data (needs the JSON module: Redis 8 / Stack) |
| Postgres       | `storage/postgres`                         | any        | you already run Postgres; transactional source                                         |
| Drizzle        | `storage/drizzle`                          | any        | you use Drizzle — table in your migrations, your pool                                  |
| MongoDB        | `storage/mongodb`                          | any        | you already run Mongo                                                                  |
| SQLite         | `storage/sqlite`                           | **Bun**    | single-node persistence, zero deps                                                     |
| libSQL / Turso | `storage/libsql`                           | any / edge | edge-replicated runtime, serverless SQLite                                             |
| Cloudflare KV  | `storage/cloudflare-kv`                    | Workers    | runtime snapshots inside Cloudflare Workers                                            |
| Anything else  | `storage/unstorage`                        | any        | 20+ drivers (Upstash, Vercel KV, S3/R2, Netlify, …)                                    |

A common production split is a **durable, transactional source** (Postgres/Redis)
plus a **fast, close-to-the-app runtime** (Redis/libSQL/KV). See the
[storage-combo examples](../examples/README.md).
