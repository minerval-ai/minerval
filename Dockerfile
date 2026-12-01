# Build stage
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Production stage
FROM node:22-alpine
# What this image is (docs/releases.md, "Versions"). The version is the one
# package.json states, which the image carries, so a build of a checked-out
# release needs nothing passed; MINERVAL_VERSION, where passed, says the same
# and wins. MINERVAL_COMMIT is the commit the image is built from (the deploy
# passes GITHUB_SHA): reported at GET /setup/version, and stamped on agent
# runs and setup parts so prompts link to their source (config.ts). GIT_SHA
# is the argument's older name, still taken.
ARG MINERVAL_VERSION=""
ARG MINERVAL_COMMIT=""
ARG GIT_SHA=""
ENV MINERVAL_VERSION=$MINERVAL_VERSION MINERVAL_COMMIT=${MINERVAL_COMMIT:-$GIT_SHA}
# git: the eval session worker pushes a session's branch (docs/eval-sessions.md).
RUN apk add --no-cache curl git
RUN addgroup -S minerval && adduser -S minerval -G minerval
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY admin_constitution.md* ./
# The domain skills, read from disk at boot: src/llm/prompts/skills.ts
# resolves them at ../../../skills from dist/llm/prompts, i.e. /app/skills.
# Without them the process throws before it serves anything, so this COPY is
# load-bearing, not packaging.
COPY skills/ ./skills/
# The caller skills and the constitution's copy (#620): src/mcp/caller-skills.ts
# serves them as MCP resources from ../../plugin/skills, i.e. /app/plugin/skills.
COPY plugin/skills/ ./plugin/skills/
# The operational scripts (seeds, backfills) and the TypeScript they import.
# They run under tsx and import `../src/...`, not the compiled dist, so src/
# has to be here for scripts/ to be anything other than dead weight in the
# image — and the image is the only place a script can reach a private RDS.
# The server itself still runs dist; this is for one-off tasks.
COPY scripts/ ./scripts/
COPY tsconfig.json ./
COPY src/ ./src/
COPY rds-ca-bundle.pem ./
# The notes of every release up to this one (docs/releases.md, "Every image
# carries the notes"): how a deployment that reaches nothing outside still
# says, after an upgrade, what changed since the version it last ran.
COPY releases/ ./releases/
COPY src/db/migrations/ ./drizzle-migrations/
# Where a packaged deployment keeps uploaded file sets (deploy/compose.yml
# mounts a volume here and sets FILE_SET_STORE_DIR to it). Made here and
# owned by the API's user, because a new volume takes the ownership of the
# directory it is mounted over; without it the API could not write a set.
RUN mkdir -p /var/lib/minerval/file-sets && chown minerval:minerval /var/lib/minerval/file-sets
USER minerval
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1
CMD ["node", "dist/index.js"]
