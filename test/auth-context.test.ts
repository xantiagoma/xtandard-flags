// delegatedAuth receives the framework context (kit 0.1.7): the principal a host
// app already resolved (Elysia derive, Hono c.set, Express req.user) reaches the
// panel's `authenticate` without a second session lookup.
import { describe, expect, test } from "vitest";
import { Elysia } from "elysia";
import express from "express";
import { Hono, type Context } from "hono";
import type { AddressInfo } from "node:net";
import { delegatedAuth } from "../src/auth/delegated.ts";
import type { Principal } from "../src/auth/contract.ts";
import { flagsElysia } from "../src/adapters/elysia.ts";
import { flagsPanel as expressPanel } from "../src/adapters/express.ts";
import { flagsPanel as honoPanel } from "../src/adapters/hono.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";

const operator: Principal = { id: "op-1", roles: ["admin"] };
/** The session the host app resolves from its own cookie. */
const sessionFrom = (cookie: string | null | undefined) =>
  cookie?.includes("session=ok") ? operator : null;

describe("delegatedAuth gets the framework context", () => {
  test("Elysia: the principal from .derive()", async () => {
    const auth = delegatedAuth<{ user?: Principal | null }>({
      authenticate: (_request, ctx) => ctx?.user ?? null,
    });
    const app = new Elysia()
      .derive(({ headers }) => ({ user: sessionFrom(headers.cookie) }))
      .use(flagsElysia({ prefix: "/flags", sourceStorage: createMemoryStorage(), auth }));
    const get = (cookie?: string) =>
      app.handle(
        new Request("http://localhost/flags/api/projects", { headers: cookie ? { cookie } : {} }),
      );
    expect((await get("session=ok")).status).toBe(200);
    expect((await get()).status).toBe(401);
  });

  test("Hono: c.get('user') set by a middleware", async () => {
    const auth = delegatedAuth<Context>({
      authenticate: (_request, c) => (c?.get("user") as Principal | null) ?? null,
    });
    const app = new Hono();
    app.use("/flags/*", async (c, next) => {
      c.set("user" as never, sessionFrom(c.req.header("cookie")) as never);
      await next();
    });
    app.route(
      "/flags",
      honoPanel({ basePath: "/flags", sourceStorage: createMemoryStorage(), auth }),
    );
    const get = (cookie?: string) =>
      app.request("/flags/api/projects", { headers: cookie ? { cookie } : {} });
    expect((await get("session=ok")).status).toBe(200);
    expect((await get()).status).toBe(401);
  });

  test("Express: req.user set by a middleware", async () => {
    type Req = express.Request & { user?: Principal | null };
    const auth = delegatedAuth<Req>({ authenticate: (_request, req) => req?.user ?? null });
    const app = express();
    app.use((req: Req, _res, next) => {
      req.user = sessionFrom(req.headers.cookie);
      next();
    });
    app.use(
      "/flags",
      expressPanel({ basePath: "/flags", sourceStorage: createMemoryStorage(), auth }),
    );
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const base = `http://localhost:${(server.address() as AddressInfo).port}`;
      const get = (cookie?: string) =>
        fetch(`${base}/flags/api/projects`, { headers: cookie ? { cookie } : {} });
      expect((await get("session=ok")).status).toBe(200);
      expect((await get()).status).toBe(401);
    } finally {
      server.close();
    }
  });
});
