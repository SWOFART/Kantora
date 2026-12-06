FROM node:24-alpine AS workspace

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/

FROM workspace AS web-build

RUN pnpm --filter @kantora/web install --frozen-lockfile

COPY apps/web ./apps/web
RUN pnpm --filter @kantora/web build

FROM node:24-alpine AS healthcheck-build

RUN apk add --no-cache gcc musl-dev
WORKDIR /build
COPY apps/server/src/healthcheck.c ./healthcheck.c
RUN gcc -std=c17 -O2 -Wall -Wextra -Werror -o /usr/local/bin/kantora-healthcheck healthcheck.c

FROM workspace AS runtime

RUN pnpm --filter @kantora/server... install --frozen-lockfile --prod

COPY packages/contracts ./packages/contracts
COPY apps/server ./apps/server
COPY deployments ./deployments
COPY --from=web-build /app/apps/web/dist ./apps/web/dist
COPY --from=healthcheck-build /usr/local/bin/kantora-healthcheck /usr/local/bin/kantora-healthcheck

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4100

USER node

EXPOSE 4100

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/kantora-healthcheck"]

CMD ["sh", "-c", "node apps/server/src/db/migrate.mts && exec node apps/server/src/index.mts"]
