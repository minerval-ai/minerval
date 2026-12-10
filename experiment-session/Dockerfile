# An experiment session's container (docs/experiment-sessions.md, #1351):
# Python with Inspect, its published evals and Petri, a workspace of its own,
# and Claude Code driven by the runner. No checkout and no database: an
# experiment session needs nothing of Minerval's code. It holds no
# credential: every model call, the session's own and the experiment's, goes
# to the experiment session worker's gateway with the session's own token.
# Python 3.12 (inspect-petri needs it) on Debian bookworm, with Node 22 from
# its official image for Claude Code.
FROM node:22-bookworm AS node
FROM python:3.12-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep jq build-essential ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# The experiment's Python, in a virtual environment the session owns and may add to.
COPY requirements.txt /opt/requirements.txt
RUN python -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir -r /opt/requirements.txt

RUN useradd -m -s /bin/bash session && chown -R session:session /opt/venv
WORKDIR /opt/runner
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY runner.mjs ./
RUN mkdir -p /work && chown session:session /work

USER session
ENV HOME=/home/session \
    PATH=/opt/venv/bin:$PATH \
    VIRTUAL_ENV=/opt/venv \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    DISABLE_TELEMETRY=1 \
    DISABLE_AUTOUPDATER=1
ENTRYPOINT ["node", "/opt/runner/runner.mjs"]
