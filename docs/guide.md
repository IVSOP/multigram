# Multigram guide

A self-hosted library for draw.io, Excalidraw and Mermaid. Each Authentik user owns a separate library. A **blueprint** is an album of diagrams. The same diagram can belong to several blueprints.

## Local development

Run from the repository root with Docker Compose 2.32 or newer.

```sh
docker compose up
```

Open [Multigram](http://127.0.0.1:5173) after Vite starts. Click **Sign in locally** and use `alice@example.test` or `bob@example.test` with password `multigram`. Use a private browser window to test the second account. No Authentik setup, tunnel, local toolchain or `.env` file is needed.

[Compose loads the development override automatically](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/). It runs [Dex](https://dexidp.io/) on loopback port 5556 for real OIDC sign-in with disposable identities, Vite on 5173 and the share proxy on 8081. The first run downloads images and dependencies, builds the share page, then compiles Rust. Wait for Vite's ready message. The `web-build` job should exit with code 0.

- Vite hot reloads the private app. Rebuild the static share page with `docker compose run --rm --no-deps web-build` while the stack is stopped, or stop and start the stack.
- Use `docker compose up --watch` to recompile on Rust source changes, or run `docker compose restart multigram` after edits. Restarting Rust clears sessions.
- Test links in a private window on the same machine. All published ports bind to loopback. Keep this stack local because the test passwords are public.
- Development files live under `./data` on the host. The catalog is in `./data/catalog.json` and the editable sources and previews are in `./data/diagrams/`. This directory is excluded from Git and Docker builds. Keep it separate from production data. On a new machine you can create it with `mkdir -m 700 data` before the first start to run the server as your own UID.
- `docker compose down` stops the stack. Adding `-v` removes the disposable build and dependency volumes. The bind-mounted diagrams survive both commands.

## Use it

- Choose **New diagram** to start from scratch. To import, drop one or more files onto the library or an open blueprint, or click **Import** and browse. Multigram detects draw.io XML, Excalidraw JSON and Mermaid source, including files with unfamiliar extensions. If the format is unclear, choose an editor. The import dialog shows the current per-file limit.
- Imported diagrams open as drafts. Use **Save** to keep each one and **Next file** to continue a batch. Returning to the library ends the batch. The download button exports the editable source.
- In **Blueprints**, create an album and select its diagrams. Creating a diagram inside a blueprint adds it on its first save. Removing an album keeps its diagrams.
- Only the owner can save from the private library. Saves are explicit. If two tabs edit the same revision, the first save succeeds and the other receives a conflict with **Save as a copy**. Stale blueprint edits and deletes are also rejected.

## Share a diagram or blueprint

1. Click **Share**. Keep **Never**, choose **1 day**, **7 days**, **30 days**, **3 months** or **1 year**, or enter a custom date and time in your local time zone.
2. Optionally add a password and a short description for viewers. A protected link hides titles, descriptions and files until the guest enters the password.
3. Click **Create link** and copy the URL while it is visible. Send the password separately. If you lose either, revoke the link and create another.

A link opens the latest saved diagram in its editor. **Sharing gives recipients the complete file**, including all draw.io pages, hidden layers and embedded data. A blueprint includes diagrams added later. Use the title menu or arrows to switch diagrams.

Everyone who opens a link, including the owner, edits a temporary copy in that tab. Use **Download copy** or **Ctrl/Cmd+S** to keep a `.drawio`, `.excalidraw` or `.mmd` file before switching diagrams or closing the tab. The share page has no way to save to Multigram.

Use **Shared links** to search by title or description and revoke access. Revocation and expiration block further requests, including visits by guests who already entered a password. Guests can keep files they have already opened or downloaded.

**Upgrading from PNG shares?** Back up the data directory first. The first startup retires all preview-only links and their access grants so existing recipients never gain source access automatically. Your library, blueprints and thumbnails stay intact. Create new links for the files you want to share.

## Bundled editors

All three editors run in the browser and load from Multigram on demand. No editor needs its own container, hostname or port. The frontend bundles Mermaid and Excalidraw from the npm lockfile, including local Excalidraw fonts.

Docker copies draw.io's static files from a pinned image at build time. The library and share page each load draw.io in a sandboxed iframe. The parent sends the current diagram over a private message channel. The editor cannot access the parent page, link credentials or library session. Features requiring draw.io's server, such as server-side export, are unavailable.

The first open downloads about 6 MB of compressed editor scripts from Multigram. The app fetches the four largest scripts in parallel and checks their build hashes. It passes the verified bytes to each new sandbox so the browser can reuse its HTTP cache across diagrams. Only these exact scripts can run inline in the frame. If startup stalls, **Retry** reloads the frame without closing the draft.

Leave `DRAWIO_URL` unset to use the bundled editor. Remove any old value from your shell or Compose `.env`. You can override it with a trusted external embed URL on a separate origin. That editor will receive the XML of files you open in the private library. Share links always use the bundled editor.

## Browser tests

Start the local development stack on its default ports. In another terminal, run the Firefox and Chromium tests below. Both use the local Bob account. The draw.io test discards its drafts. The sharing tests create and remove sample diagrams and blueprints, verify native downloads in all three editors and check the owner’s originals after editing through a link.

```sh
cd web
npm ci
npx playwright-core install firefox chromium
npm run test:drawio
npm run test:sharing
```

## IVCR release

The production stack lives in `~/server/docker/multigram`. From this checkout run
`./build-image.sh` to build locally and print an IVCR tag derived from the image ID.
The tag covers the web bundle, Rust server and runtime. Run `docker push <printed-tag>`
yourself in an interactive terminal. Pin that same image reference in the server
Compose file. Follow its README to deploy. Development data and secrets stay out
of the image.

The IVCR stack uses its own `multigram-public-proxy:3000` tunnel origin.
Keep its Caddyfile in sync with [deploy/Caddyfile](../deploy/Caddyfile). Deploy the updated proxy configuration with the new image so all three editors load on the public hostname.

## Standalone server deployment

The example uses two browser origins. Set `APP_HOST` for the private Traefik rule, and keep `APP_URL`, `PUBLIC_URL` and the Authentik callback in sync with your hostnames.

| Origin | Route |
| --- | --- |
| `https://multigram.server.ivsop.dev` | Private Traefik → Multigram port 8080 → Authentik login |
| `https://diagrams.ivsop.dev` | Cloudflare Tunnel → public-proxy port 3000 → read-only port 8081 |

1. Apply [deploy/authentik.yaml](../deploy/authentik.yaml) as an Authentik blueprint. Alternatively create a confidential OAuth2/OIDC provider with authorization code grant, a signing key, per-provider issuer, stable user UUID subject, `openid` and `profile` scopes, claims in the ID token and a strict redirect to `https://multigram.server.ivsop.dev/auth/callback`. Use application slug `multigram`. Assign access policies in Authentik. All identities allowed to sign in can create a library.
2. On the deployment machine, copy `.env.example` to `.env`. Set the generated provider secret in `OIDC_CLIENT_SECRET`. The issuer must exactly match discovery, including the trailing slash. The app container must resolve and reach the issuer over HTTPS.
3. For the server overlay, create a Cloudflare Tunnel. Put its connector token in `MULTIGRAM_TUNNEL_TOKEN`. Publish the public hostname to **HTTP** `http://public-proxy:3000` and bypass caching for the hostname. Keep the private service and Traefik off the tunnel. Avoid logging full share paths. The tunnel shares a Docker network only with Caddy.
4. Set `DATA_PATH` to a persistent local directory writable by UID 1000. The example uses `./data`. Ensure the external Docker network `proxy` exists for Traefik.

```sh
cp -n .env.example .env
chmod 600 .env
# Fill in .env before continuing.
mkdir -p data
docker compose -f compose.yaml -f compose.server.yaml config --quiet
docker compose -f compose.yaml -f compose.server.yaml up -d --build
```

Explicit `-f` arguments skip the development override and Dex. The server overlay removes host port bindings. With just the base file, `docker compose -f compose.yaml up -d --build` binds the library to loopback port 8080 and the public proxy to loopback port 8081. For a local setup use `APP_URL=http://localhost:8080`, `PUBLIC_URL=http://localhost:8081` and register `http://localhost:8080/auth/callback`. A reachable OIDC provider is still required.

The share proxy serves the share page, editor assets and authorized files from port 8081. Its only allowed POST is `/api/unlock` for password checks. Keep the browser origin equal to `PUBLIC_URL` and preserve the `Origin` and `X-Share-Access` headers. Recreate the proxy when updating its Caddyfile.

Check the proxy health with `docker compose ps`. Only its local health check can use `/healthz` through Caddy. Sign in with two different users to check isolation. Open a password-protected link off the private network, then revoke it and reload. The public hostname should return 404 for `/`, `/healthz`, `/api/library`, `/auth/login` and `/drawio/editor`.

## Storage and access

The Rust service uses a local filesystem, with no database. `diagrams/` holds native files and PNGs by UUID and revision. `catalog.json` holds titles, owner IDs, memberships, revisions, link descriptions, token hashes and optional password hashes. Run a single writer per volume. A file lock guards against accidental duplicate instances. New files are written before the catalog is atomically replaced. Old revisions are removed, so this is not version history. Avoid editing files behind the server. Stop the service and back up the entire data directory together. Treat backups as private.

The owner key combines OIDC issuer and subject. Changing either creates a different library. Login uses authorization code with PKCE, state and nonce. Sessions live in memory for up to 12 hours and end on restart. Signing out ends the Multigram session only. Provider secrets come from deployment configuration.

Share URLs contain random keys. Multigram stores a digest of each key and hashes optional passwords with Argon2id. After eight failed attempts on a link within a minute, guests must wait before retrying. Unlocking grants access to that link in the current tab for up to an hour. Reloading the page or restarting the server requires the password again.

Before downgrading to a release without password support, revoke all password-protected links, including expired ones. Older versions cannot read a catalog containing protected grants.

## Backend logs

Run `docker compose logs -f multigram` to follow requests. Use the same `-f` arguments you used to start the deployment. Each response records the listener, method, route, status and time to response headers in milliseconds. Responses use `INFO` by default, `WARN` for 4xx, `ERROR` for 5xx and `DEBUG` for successful health checks.

The route is the pattern Axum matched. For example, a request to `/api/share/example-key` appears as `/api/share/{key}`. The callback appears as `/auth/callback` without its query string. If Axum provides no pattern, the log says `unmatched`. Request logs omit headers, cookies and bodies.

Set `RUST_LOG` in the Compose `.env` file or the process environment. The default is `info`. Use `warn` to see only warnings and errors, or `debug` to include health checks. Only Multigram log targets are enabled. Recreate the service after changing the Compose setting.

## Size limits

Set these optional environment variables in the Compose `.env` file or in the server process environment. Use positive whole numbers in MiB. Both Compose configurations use the server defaults when the variables are unset.

| Variable | Default | Applies to |
| --- | ---: | --- |
| `MAX_DIAGRAM_MIB` | 64 | Each imported file and the UTF-8 source of each saved diagram |
| `MAX_PREVIEW_MIB` | 64 | Decoded PNG pixels before the server re-encodes the preview |
| `MAX_SAVE_REQUEST_MIB` | 256 | The full JSON save request, including the Base64 preview |

By default, the request limit is twice the sum of the diagram and preview limits to allow for encoding overhead. Leave it unset to scale automatically. An explicit request limit must exceed the diagram limit. A reverse proxy can impose a smaller limit.

After changing `.env`, run `docker compose up -d` again, using the same `-f` arguments as the original deployment. Refresh the browser to see the new import limit. The frontend reads it from the server at runtime.

## Native development with an external OIDC provider

Use Rust 1.101 and Node 24, matching the Docker build. Export `APP_URL`, `PUBLIC_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` in the shell. Build the draw.io assets once and refresh them after changes to the pinned image or bridge. The binary reads the environment through Clap and does not load a dotenv file. See `cargo run -- --help` for paths and addresses.

```sh
docker build --target drawio-assets --output type=local,dest=./drawio .
(cd web && npm ci && npm run build)
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo run --locked
```

For hot reload, set the backend's `APP_URL` to `http://127.0.0.1:5173`, register its callback, start the Rust process, then run `npm run dev` in `web/`. Vite proxies the private API, authentication, draw.io files and Excalidraw fonts to port 8080. Open public shares through the separate backend share listener on port 8081.

Docker builds the Vite frontend separately, uses [cargo-chef](https://github.com/LukeMathWalker/cargo-chef) to cache Rust dependencies, and copies the binary and static assets into a non-root runtime image. Keep the lockfiles under review. Run `cargo update` for compatible releases and review major versions separately. Renovate can propose updates if enabled on the repository. No application updater runs on the server.

References include [Authentik's OAuth2/OIDC provider](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/), the [draw.io embed protocol](https://www.drawio.com/docs/reference/embed-mode/) and the [Mermaid rendering API](https://mermaid.js.org/config/usage.html).
