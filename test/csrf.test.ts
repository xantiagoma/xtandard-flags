// The panel's CSRF check (kit `createPanelHandler`, on by default): a cross-site
// request a browser can send without a preflight is refused unless its origin is
// trusted; JSON, bearer tokens and the UI's X-Xtandard-Csrf header pass.
import { describe, expect, test } from "vitest";
import { createFetchHandler, type FlagsPanelOptions } from "../src/server/create-fetch-handler.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";

const EVIL = "https://evil.example";
const APP = "https://app.example.com";
const ENV = "http://flags.local/api/projects/default/environments/production";

const panel = (extra: Partial<FlagsPanelOptions> = {}) =>
  createFetchHandler({ sourceStorage: createMemoryStorage(), ...extra });

/** A cross-site form-style POST that creates a project (`text/plain` needs no preflight). */
const formPost = (origin: string, headers: Record<string, string> = {}) =>
  new Request("http://flags.local/api/projects", {
    method: "POST",
    headers: {
      origin,
      "sec-fetch-site": "cross-site",
      "content-type": "text/plain",
      cookie: "session=1",
      ...headers,
    },
    body: JSON.stringify({ key: "pwned" }),
  });

describe("panel CSRF (on by default)", () => {
  test("a cross-site text/plain POST is refused with 403 CSRF", async () => {
    const res = await panel().fetch(formPost(EVIL));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CSRF");
  });

  test("a cross-site bodyless POST (archive) is refused", async () => {
    const res = await panel().fetch(
      new Request(`${ENV}/flags/any/archive`, {
        method: "POST",
        headers: { origin: EVIL, "sec-fetch-site": "cross-site" },
      }),
    );
    expect(res.status).toBe(403);
  });

  test("same-origin, JSON, the UI's CSRF header and bearer tokens pass", async () => {
    const { fetch } = panel();
    const passes = async (req: Request) => expect((await fetch(req)).status).not.toBe(403);
    await passes(formPost("http://flags.local", { "sec-fetch-site": "same-origin" }));
    await passes(formPost(EVIL, { "content-type": "application/json" }));
    await passes(formPost(EVIL, { "x-xtandard-csrf": "1" }));
    await passes(formPost(EVIL, { authorization: "Bearer t" }));
  });

  test("allowedOrigins and the panel's cors origins are trusted", async () => {
    expect((await panel({ csrf: { allowedOrigins: [APP] } }).fetch(formPost(APP))).status).toBe(
      201,
    );
    expect(
      (await panel({ cors: { origin: APP, credentials: true } }).fetch(formPost(APP))).status,
    ).toBe(201);
    expect((await panel({ csrf: { allowedOrigins: [APP] } }).fetch(formPost(EVIL))).status).toBe(
      403,
    );
  });

  test("csrf: false turns it off", async () => {
    expect((await panel({ csrf: false }).fetch(formPost(EVIL))).status).toBe(201);
  });
});
