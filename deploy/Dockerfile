# syntax=docker/dockerfile:1.7
# Two images from one build (context = repo root):
#   docker build -f deploy/Dockerfile --target core -t ztr-core:local .
#   docker build -f deploy/Dockerfile --target web  -t ztr-web:local  .
# core: built core + CLI (`ztr`) + the registry index, with the packed first-party tools or without them.
# web:  the Next.js standalone server (apps/web, output: 'standalone').
# Build-context exclusions: deploy/Dockerfile.dockerignore. No secrets are baked into either image;
# everything secret arrives at runtime from deploy/.env through docker-compose.yml.
# The registry signing key is optional (core trusts the registry baked into this image without a
# signature; signatures matter for remote registries). When given it is the one build-time secret: it arrives only as the BuildKit secret
# `registry_signing_key` (a tmpfs mount for one RUN step), never as ARG, ENV or COPY, so it is in no
# layer and no `docker history` entry:
#   docker build -f deploy/Dockerfile --target core --secret id=registry_signing_key,src=<key.pem> .
#   docker compose build core            # with ZTR_REGISTRY_SIGNING_KEY (PEM content) exported
# Without the secret the index is built without a signature, which is the normal open-source build.
# Build argument ZTR_VOYCIV_UPSTREAM_HOST (optional): another address for VoyCiv than the default in
# tools/voyciv/src/upstream.ts. A bare host name; empty or unset means the default.
# Build argument ZTR_TOOLS (optional; registry/README.md, "Two kinds of image"):
#   bundled   packs every tool of tools/ into the core image: offline use and own builds
#   download  needs no tools/: the image holds the fixed list (registry/pinned/) and no package, and
#             core downloads a tool when it is installed
# Empty or unset means bundled while ZTR_TOOLS_ADDRESS in deploy/.env.template is empty, else download.

ARG NODE_IMAGE=node:22-slim

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NEXT_TELEMETRY_DISABLED=1 \
    CI=true
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /repo

# ---------------------------------------------------------------------------------------------
FROM base AS build
# Compiling core needs about 1900 MB of heap. Node's own limit follows the memory of the machine and is too low
# below 4 GB. One package at a time keeps the whole build within about 2500 MB.
ENV NODE_OPTIONS=--max-old-space-size=1950 TURBO_CONCURRENCY=1
COPY . .
ARG ZTR_VOYCIV_UPSTREAM_HOST=
ARG ZTR_TOOLS=
# Stops here when the options do not fit together. A download build goes on without tools/.
RUN mode="$(node registry/image.mjs check)" \
 && echo "tools: $mode" \
 && if [ "$mode" = download ]; then rm -rf tools; fi
RUN pnpm install --frozen-lockfile
# Libraries, core, CLI and web, then registry/index.json: with the tool bundles (`tools:build`), or
# from the fixed list when there is no tools/.
# Optional build secret `registry_signing_key` (a `ztr tool keygen` key file) signs the index
# into index.json.sig. Core trusts this bundled index without one; a remote registry needs a signature
# that verifies against ZTR_REGISTRY_PUBKEYS.
# The scripts get the secret's mount path (never its content) and never log the key.
RUN --mount=type=secret,id=registry_signing_key,required=false \
    pnpm exec turbo run build --filter=@ztr/core... --filter=@ztr/cli... --filter=@ztr/web... \
 && if [ -s /run/secrets/registry_signing_key ]; then \
      echo 'registry: signing index.json with build secret registry_signing_key'; \
      export ZTR_REGISTRY_SIGNING_KEY=/run/secrets/registry_signing_key; \
    else \
      echo 'registry: building index.json without a signature (optional; the bundled registry is trusted as is)'; \
    fi \
 && if [ -d tools ]; then pnpm run tools:build; else node registry/image.mjs place; fi
# Runtime files of the server packages (dist, migrations, schemas, package.json), without
# sources and node_modules; production dependencies are installed separately below.
RUN mkdir -p /out/runtime /out/manifests \
 && for d in apps/core apps/cli packages/*; do \
      tar -C /repo --exclude="$d/node_modules" --exclude="$d/src" --exclude='*.test.*' \
          --exclude='tsconfig*.json' --exclude='*.config.ts' --exclude='*-setup.ts' -cf - "$d" | tar -C /out/runtime -xf - ; \
    done \
 && cp -r registry /out/runtime/registry \
 && rm -rf /out/runtime/registry/*.mjs /out/runtime/registry/*.ts /out/runtime/registry/pinned \
 && cp package.json pnpm-lock.yaml pnpm-workspace.yaml /out/manifests/ \
 && find apps packages $([ ! -d tools ] || echo tools) -name package.json -not -path '*/node_modules/*' \
      -exec sh -c 'mkdir -p "/out/manifests/$(dirname "$1")" && cp "$1" "/out/manifests/$1"' _ {} \;

# ---------------------------------------------------------------------------------------------
FROM base AS core-deps
COPY --from=build /out/manifests/ ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter @ztr/cli... --filter @ztr/core...

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS core
ENV NODE_ENV=production \
    PORT=8787 \
    ZTR_DATA_DIR=/data \
    ZTR_REGISTRY_URL=file:///app/registry/index.json
WORKDIR /app
COPY --from=core-deps --chown=root:root /repo/ ./
COPY --from=build --chown=root:root /out/runtime/ ./
COPY --from=build --chown=root:root /repo/LICENSE /repo/NOTICE ./
RUN printf '#!/bin/sh\nexec node /app/apps/cli/dist/index.js "$@"\n' > /usr/local/bin/ztr \
 && chmod 0755 /usr/local/bin/ztr \
 && groupadd --system --gid 10001 ztr \
 && useradd --system --uid 10001 --gid ztr --home-dir /data --shell /usr/sbin/nologin ztr \
 && mkdir -p /data && chown ztr:ztr /data && chmod 0700 /data
USER ztr
EXPOSE 8787
VOLUME ["/data"]
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/core/dist/server.js", "--role=all"]

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
RUN groupadd --system --gid 10001 ztr \
 && useradd --system --uid 10001 --gid ztr --no-create-home --shell /usr/sbin/nologin ztr
# Standalone output traces from the repo root, so the server sits at apps/web/server.js.
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone/ ./
COPY --from=build --chown=root:root /repo/apps/web/.next/static/ ./apps/web/.next/static/
COPY --from=build --chown=root:root /repo/apps/web/public/ ./apps/web/public/
# NOTICE holds the licence texts of the fonts and components that are in the pages.
COPY --from=build --chown=root:root /repo/LICENSE /repo/NOTICE ./
USER ztr
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/web-health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
