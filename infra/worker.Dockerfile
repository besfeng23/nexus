FROM node:22-alpine AS base
WORKDIR /app
RUN corepack enable

COPY pnpm-workspace.yaml package.json ./
COPY packages ./packages
COPY apps/workflow-worker ./apps/workflow-worker

RUN pnpm install --frozen-lockfile || pnpm install
CMD ["node", "apps/workflow-worker/dist/index.js"]
