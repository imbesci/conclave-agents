# The agent worker and the agents API. Node runs the TypeScript sources directly (type stripping), so there is no build
# step; CI type-checks.
FROM node:22-slim AS deps
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/harness/package.json packages/harness/
COPY packages/agent-defs/package.json packages/agent-defs/
COPY services/worker/package.json services/worker/
COPY services/api/package.json services/api/
RUN pnpm install --frozen-lockfile --prod

FROM node:22-slim
# RDS server certificates, so database connections verify the server.
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
RUN chmod 644 /etc/ssl/certs/rds-global-bundle.pem && useradd --uid 10001 --create-home conclave
WORKDIR /app
COPY --from=deps --chown=conclave /app /app
COPY --chown=conclave packages packages
COPY --chown=conclave services services
COPY --chown=conclave package.json tsconfig.json ./
ENV NODE_ENV=production HOST=0.0.0.0 NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem
USER 10001
CMD ["node", "services/worker/src/main.ts"]
