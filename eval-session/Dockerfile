# An eval session's container (docs/eval-sessions.md, #1183): a checkout of
# Minerval at the commissioned commit, a Postgres of its own that never
# touches the deployment's database, scratch space, and Claude Code driven
# by the runner. It holds no production credential: its model calls go to
# the eval session worker's gateway with the session's own token, its
# checkout comes through the gateway, and its branch is pushed by the
# worker from the patches it hands back.
# Postgres 16 with pgvector, the image the packaged deployment's database
# runs (deploy/compose.yml), with Node 22 from its official image: both are
# Debian bookworm.
FROM node:22-bookworm AS node
FROM pgvector/pgvector:pg16
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ripgrep jq python3 python3-pip python3-venv build-essential ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN useradd -m -s /bin/bash session
WORKDIR /opt/runner
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
# Every module the runner is made of, so a new one is never left behind.
COPY *.mjs entrypoint.sh ./
RUN chmod +x entrypoint.sh && mkdir -p /work && chown session:session /work

USER session
ENV HOME=/home/session \
    PGDATA=/home/session/pgdata \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    DISABLE_TELEMETRY=1 \
    DISABLE_AUTOUPDATER=1
ENTRYPOINT ["/opt/runner/entrypoint.sh"]
