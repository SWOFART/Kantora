FROM node:24-alpine AS workspace

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/

FROM workspace AS web-build

RUN pnpm --filter @kantora/web install --frozen-lockfile

COPY packages/contracts/src ./packages/contracts/src
COPY apps/web ./apps/web
RUN pnpm --filter @kantora/web build

FROM workspace AS runtime

RUN pnpm --filter @kantora/server... install --frozen-lockfile --prod

COPY packages/contracts ./packages/contracts
COPY apps/server ./apps/server
COPY deployments ./deployments
COPY --from=web-build /app/apps/web/dist ./apps/web/dist

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4100

USER node

EXPOSE 4100

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4100)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["sh", "-c", "node apps/server/src/db/migrate.mts && exec node apps/server/src/index.mts"]
