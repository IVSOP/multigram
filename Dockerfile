# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node

# Build input only. Tomcat, servlets, integrations and the service worker stay out.
FROM --platform=$BUILDPLATFORM jgraph/drawio:32.6.9@sha256:77bf6d04657320efc972575327461b5e3acc04a123182faf907f13fc7d75200b AS drawio
FROM node AS prepare-drawio
WORKDIR /editor
COPY deploy/drawio/ /support/
RUN --mount=from=drawio,source=/usr/local/tomcat/webapps/draw,target=/source \
    set -eu; mkdir static; cp /source/index.html .; cp /support/LICENSE .; \
    for item in js images img mxgraph math4 resources shapes stencils styles templates export-fonts.css favicon.ico; do \
      cp -R "/source/$item" static/; \
    done; \
    rm static/js/integrate.min.js static/js/viewer.min.js static/js/viewer-static.min.js; \
    node /support/prepare.mjs; \
    find static -type f -size +8k \( -name '*.js' -o -name '*.css' -o -name '*.txt' -o -name '*.xml' -o -name '*.svg' -o -name '*.json' \) -exec gzip -kn {} +

FROM scratch AS drawio-assets
COPY --from=prepare-drawio /editor/ /

FROM node AS web
WORKDIR /web
COPY web/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-fund --no-audit
COPY web/ ./
RUN npm run build

FROM rust:1.101.0-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 AS rust

FROM rust AS dev
WORKDIR /app
COPY --from=drawio-assets / /app/drawio/

FROM rust AS chef
RUN cargo install cargo-chef --version 0.1.79 --locked
WORKDIR /app

FROM chef AS planner
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS build
COPY --from=planner /app/recipe.json .
RUN cargo chef cook --release --locked --recipe-path recipe.json
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
RUN cargo build --release --locked && install -d -o 1000 -g 1000 /data

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
WORKDIR /app
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /app/target/release/multigram /usr/local/bin/multigram
COPY --from=build --chown=1000:1000 /data /data
COPY --from=web /web/dist /app/web/dist
COPY --from=drawio-assets / /app/drawio/
ENV DATA_DIR=/data LISTEN=0.0.0.0:8080 SHARE_LISTEN=0.0.0.0:8081
USER 1000:1000
EXPOSE 8080 8081
ENTRYPOINT ["multigram"]
