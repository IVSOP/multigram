# Multigram

A self-hosted diagram library with draw.io, Excalidraw and Mermaid support.

![Multigram showing six diagram thumbnails and three blueprints](docs/library.png)

## Features

- Manage draw.io, Excalidraw and Mermaid in a self-hosted app.
- Group diagrams into albums called **blueprints**.
- Share diagrams or groups of diagrams through a single URL.

## Try an example

```sh
docker compose up
```

Open Multigram at `http://127.0.0.1:5173`

User: `alice@example.test`

Password: `multigram`

## Production deployment

This example uses [Docker Compose](compose.yaml) and Authentik at `auth.example.com`. Other URLs are also all set to examples

### Sign-in with Authentik

1. In the [Authentik blueprint](deploy/authentik.yaml), set `meta_launch_url` to `https://diagrams.example.com`, the redirect URI to `https://diagrams.example.com/auth/callback`, and `logout_uri` to `https://diagrams.example.com/auth/backchannel-logout`.
2. In Authentik, [import the blueprint](https://docs.goauthentik.io/customize/blueprints/#imported-flow) under **Blueprints → Import → File upload**.
3. Copy the client secret from **Applications → Providers → Server Multigram** into `.env`.

#### Logout and existing deployments

After deploying the updated app, set **Logout Method** to **Back-channel** and **Logout URI** to `https://diagrams.example.com/auth/backchannel-logout` on the existing **Server Multigram** provider. Use the private library hostname. Authentik workers need direct HTTPS access to this path without an interactive proxy login.

Multigram verifies [signed logout notifications](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/frontchannel_and_backchannel_logout/) against the issuer's public keys. A session ID revokes the matching provider session. A subject alone revokes all that user's library sessions. To check delivery, sign in with a test account, delete its session in Authentik, then reload the library. You should see the sign-in page. If delivery fails, the local session can last up to 12 hours. Sessions live in memory, so run one Multigram instance per library.

**Sign out** clears the local cookie and session, then opens the provider's end-session page when available. The blueprint keeps Authentik's default provider invalidation flow, so other apps stay signed in. To sign out of Authentik and other connected apps too, select [`default-invalidation-flow`](https://docs.goauthentik.io/add-secure-apps/providers/single-logout/) on the provider. Shared links have separate access controls and remain valid until revoked or expired.

### Docker Compose

Create `.env` next to `compose.yaml`.

```dotenv
COMPOSE_FILE=compose.yaml
APP_URL=https://diagrams.example.com
PUBLIC_URL=https://share.example.com
OIDC_ISSUER=https://auth.example.com/application/o/multigram/
OIDC_CLIENT_ID=server-multigram
OIDC_CLIENT_SECRET='your-authentik-client-secret'
```

### Reverse proxy

You’ll need two domains, one for the library and one for shared links. We recommend using a reverse proxy to provide HTTPS and forward each domain to the right port. This is the setup if you don't have the proxy inside docker:

| Domain | Destination on the server |
| --- | --- |
| `diagrams.example.com` (library) | `http://127.0.0.1:8080` |
| `share.example.com` (shared links) | `http://127.0.0.1:8081` |

<details>
<summary>Docker Compose example with Caddy</summary>

Point both domains at your server and open ports 80 and 443. Save this as `compose.https.yaml` next to `compose.yaml` and set `COMPOSE_FILE=compose.yaml:compose.https.yaml` in `.env`.

```yaml
services:
  https:
    image: caddy:2-alpine
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    networks: [default, shares]
    volumes:
      - certificates:/data
    configs:
      - source: sites
        target: /etc/caddy/Caddyfile

configs:
  sites:
    content: |
      ${APP_URL} {
          reverse_proxy multigram:8080
      }
      ${PUBLIC_URL} {
          reverse_proxy public-proxy:3000
      }

volumes:
  certificates:
```

</details>
