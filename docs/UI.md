# UI

The admin UI is a bundled single-page application (SPA). It is built with React, Vite, and Tailwind v4, compiled to `dist/ui`, and served by the panel handler. Consumers who mount the panel do not install or import React — it is a build-time dependency of the UI package only, never a peer dependency of `@xtandard/flags`.

---

## Bundled SPA Model

The panel handler serves the admin UI from the `dist/ui` directory at build time. The SPA is a static bundle:

```
dist/ui/
  index.html        ← entry point; receives <base> and bootstrap config at serve time
  assets/           ← hashed JS/CSS chunks
```

The handler injects two things into `index.html` before serving it:

1. `<base href="/{basePath}/">` — resolves all relative asset URLs under the mount path.
2. `<script>window.__FLAGS_CONFIG__ = { title, basePath, readonly, defaultProjectKey, defaultEnvironmentKey }</script>` — bootstrap config read by the SPA on startup.

The `/config` API endpoint returns the same object for dynamic runtime use.

---

## Served Routes

The panel handler (`createFetchHandler`) dispatches in this order:

1. **Healthcheck** — `GET /healthcheck` (under the base path) answers `{ "ok": true }`.
1. **JSON API** — paths matching `/api/*` or `/config`. Any other method than `GET`/`HEAD` outside the API is a `405` with `Allow`.
1. **Static assets** — paths ending in a file extension that exist under `dist/ui`.
1. **404** — a path that looks like a static asset (`/assets/main.abc123.js`) but is not found.
1. **SPA fallback** — everything else (including `/`, `/flags/my-flag`, etc.) returns the injected `index.html`.

This means the SPA can use client-side routing freely — any unknown path falls through to `index.html`.

---

## Routing (wouter, pluggable)

The dashboard routes views and selection via [wouter](https://github.com/molefrog/wouter), with a pluggable location strategy (see [ADR 0005](ADR/0005-ui-routing.md)):

- **Bundled SPA** → **browser-history** routing based at `basePath` (clean paths like `/flags/my-flag`); the SPA-catch-all above makes deep links survive refresh.
- **`<FlagsDashboard>` embed** → **hash** routing by default (`#/…`) so it never touches the host app's router. Override with the `routing` prop: `"hash" | "browser" | "memory"` or a custom wouter hook (+ `routerBase`).

Routes: `/` (+ `/flags`), `/flags/:key` (`/flags/new` = create), `/segments(/:key)`, `/snapshots(/:version)`, `/audit`. The selected **project/environment** ride in the query (`?project=&env=`) and are preserved across navigation; the flags list also persists its filter (`?tab=archived`) and search (`?q=`). The "new flag" modal is intentionally ephemeral (the editor itself is the route).

## Snapshots: download / import

From `/snapshots` you can move a version's configuration in and out as JSON (see [ADR 0011](ADR/0011-snapshot-import-export.md)):

- **Download** — the snapshot detail dialog has a **Download JSON** button (`snapshot-vN.json`). The file embeds a `"$schema"` reference to `GET /api/schema.json`, so editors like VS Code validate and autocomplete it.
- **Import** — the **Import JSON** button (header) loads a `{ flags, segments? }` document **into the draft** (replacing it), then routes to Flags so you can review the diff and **publish** it as a new version. Import does not create a version directly — it reuses the normal draft → diff → publish flow, so an unwanted import is one **Discard** away. Invalid input is rejected (422) before anything is written; extra fields like `$schema`/`version` are ignored, so a downloaded snapshot re-imports cleanly.

`GET /api/schema.json` serves a self-contained JSON Schema (2020-12) for import documents, unauthenticated and CORS-open so editors can fetch it from a `$schema` URL. (Round-trip is functional, not byte-exact: published snapshots inline `inSegment` segments into flags, so a re-import evaluates identically but won't restore every original named segment.)

## Branding

The navbar is configurable via `createFetchHandler({ title, logoUrl })` (or `TITLE` / `LOGO_URL` env vars on the standalone, or props on `<FlagsDashboard>`):

- `title` — wordmark text (default `@xtandard/flags`), shown when no `logoUrl` is set.
- `logoUrl` — a logo image shown in place of the title wordmark (height-constrained, max-width 320px).

There is no default glyph — the navbar shows the title wordmark, or your logo when `logoUrl` is set.

## One-command demo

```bash
bun run demo        # boots a throwaway in-memory standalone + seeds a full dataset
bun run seed:demo   # seeds an already-running server ($BASE_URL)
```

---

## Building the UI

```bash
bun run build:ui
# Runs: vite build --config vite.ui.config.ts
# Output: dist/ui/
```

During development:

```bash
bun run dev:ui
# Runs: vite --config vite.ui.config.ts
# Starts Vite dev server for the UI only (not the panel API)
```

The full build (library + UI):

```bash
bun run build
# Runs: bun run build:lib && bun run build:ui
```

---

## `basePath` and `window.__FLAGS_CONFIG__`

When you mount the panel at a non-root path (e.g., `/flags`), set `basePath: "/flags"` in `FlagsPanelOptions`. The handler:

1. Prepends `<base href="/flags/">` to `index.html`.
2. Injects `window.__FLAGS_CONFIG__.basePath = "/flags"`.

The SPA reads `window.__FLAGS_CONFIG__` on startup so it can construct correct API URLs and router base paths relative to the mount point.

---

## No React Peer for Consumers

Mounting the panel does not require React in your project. The SPA is pre-built into `dist/ui`. The handler serves static files — it has no React dependency.

React is only a dev dependency used to build the UI bundle. If you are building the package from source, `react` and `react-dom` are in `devDependencies`.

---

## Custom UI Directory

The default `uiDir` is resolved relative to the package installation path (`./ui` beside the built module). You can override it for Docker image path adjustments or to serve a custom-built UI:

```ts
import { createFetchHandler } from "@xtandard/flags";

const { fetch, core } = createFetchHandler({
  sourceStorage,
  uiDir: "/app/dist/ui", // absolute path inside the container
});
```

The standalone app reads `UI_DIR` from the environment for the same purpose.

---

## Fallback Page

If the `dist/ui` directory is absent (e.g., the library was installed but `bun run build:ui` has not run), the handler serves a minimal fallback HTML page that:

- Displays the configured `title`.
- Notes that the UI bundle is not built and instructs you to run `bun run build:ui`.
- Makes clear that the JSON API at `api/` is fully available.

This lets the API and CLI work without the UI being built.

## Advanced: embed as a React component (`@xtandard/flags/react`)

Most consumers mount the bundled SPA via a framework adapter and never install
React. For teams that want the dashboard inside an existing React app:

```tsx
import { FlagsDashboard } from "@xtandard/flags/react";
import "@xtandard/flags/react/styles.css";

// Point it at wherever the panel API (+ /config) is mounted:
export default function FlagsPage() {
  return <FlagsDashboard apiBaseUrl="/flags" />;
}
```

`react` and `react-dom` are (optional) peer dependencies in this mode; TanStack
Query and styles are bundled. The component ships as `dist/react.js` + a single
`dist/react.css`. See [`examples/react-embed`](../examples/react-embed) for a
working host app (Vite dev proxy → standalone panel).

### Theme

The whole dashboard (surfaces, text, borders, dialogs, toasts, the JSON editor
and diff viewers) always resolves to **one** theme, applied as `data-theme` on
the dashboard's own wrapper. The host document is never modified. The `theme`
prop picks who decides:

| `theme`            | Behavior                                                                                                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"auto"` (default) | The dashboard's own system/light/dark switcher, persisted in `localStorage`.                                                                                                                                                                                            |
| `"inherit"`        | Follow the host page, live. Reads a `dark`/`light` class, a `data-theme` (or `data-mode`/`data-color-scheme`) attribute, or an inline `color-scheme` on `<html>`, then `<body>`; falls back to the OS `prefers-color-scheme` only when the host sets none. No switcher. |
| `"light"`/`"dark"` | Fixed. Pass your app's resolved theme to drive it directly. No switcher.                                                                                                                                                                                                |

```tsx
// Host with class-based dark mode (`<html class="dark">`), e.g. a Tailwind/shadcn app:
<FlagsDashboard apiBaseUrl="/flags" theme="inherit" />

// Or hand over the theme your app already resolved:
<FlagsDashboard apiBaseUrl="/flags" theme={resolvedTheme === "dark" ? "dark" : "light"} />
```

### Pre-selecting the project/environment

By default the dashboard opens on the server's configured defaults. An embed
host can pre-select a different pair — e.g. an admin panel rendering one
dashboard per tenant/environment:

```tsx
<FlagsDashboard apiBaseUrl="/flags" initialProjectKey="billing" initialEnvironmentKey="staging" />
```

Precedence: the **URL** wins when it names one (`?project=` / `?env=` — deep
links restore context and the in-app switcher keeps working), then the
`initial*` props, then the server `/config` defaults.

### Cross-origin embed (dashboard and panel on different origins)

When the app hosting `<FlagsDashboard>` is served from a **different origin**
than the panel API (e.g. SPA on `app.example.com`, panel on
`api.example.com/flags`), cookie-based auth needs two matching settings — one on
each side:

**Client** — send credentials cross-origin (default is `same-origin`, which
drops the cookie):

```tsx
<FlagsDashboard apiBaseUrl="https://api.example.com/flags" credentials="include" />
```

For a non-cookie scheme (bearer token, extra headers), pass a custom `fetch`
instead:

```tsx
<FlagsDashboard
  apiBaseUrl="https://api.example.com/flags"
  fetch={(input, init) =>
    fetch(input, { ...init, headers: { ...init?.headers, authorization: `Bearer ${token}` } })
  }
/>
```

**Server** — enable CORS on the panel itself so it returns the required headers
and answers the `OPTIONS` preflight, independent of the host framework's own
CORS middleware (which may not wrap a mounted sub-handler):

```ts
flagsPanel({
  basePath: "/flags",
  sourceStorage,
  cors: { origin: "https://app.example.com", credentials: true }, // exact origin, not "*"
  auth,
  authorization,
});
```

`cors.origin` accepts an exact origin, `"*"`, a list, or a predicate
`(origin) => boolean`. With `credentials: true` the browser forbids `"*"`, so the
handler echoes the caller's exact origin (and adds `Vary: Origin`). Also
supports `methods`, `headers`, and `maxAge`.

The panel's CSRF check (on by default) trusts the origins `cors` allows, so a
cross-origin embed needs nothing more. If your framework owns CORS instead (see
below), the dashboard still passes: it sends JSON, and adds the `X-Xtandard-Csrf`
header to bodyless `POST`s. See
[Deployment → Cookie/Session Auth and CSRF](DEPLOYMENT.md#cookiesession-auth-and-csrf).

**Who owns CORS — set it on exactly one layer.** The panel does **not** inherit
your host framework's CORS middleware; it's a standalone handler. Whether that
middleware even reaches the panel depends on how you integrate:

- **Mounted handler** (`Elysia.mount` / Hono / Express sub-app): the host's
  `cors()` plugin generally does **not** wrap a mounted handler, so the panel
  gets no CORS from it → use the panel's `cors` option.
- **Typed plugin** (e.g. `flagsElysia`): declares real routes the host `cors()`
  **does** wrap → leave the panel `cors` unset and let the host handle it.

Never both: two `Access-Control-Allow-Origin` headers on one response make the
browser reject it. You also don't need to re-list `headers` — the preflight
reflects the request's `Access-Control-Request-Headers` by default.
