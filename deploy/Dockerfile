# The output is plain JavaScript, so it is built once and copied into each platform's image.
FROM --platform=$BUILDPLATFORM node:26-alpine AS build
WORKDIR /src
RUN npm install -g pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:26-alpine
ENV NODE_ENV=production WEB_DIR=/app/web DOWNLOAD_DIR=/app/download MIGRATIONS_DIR=/app/hub/migrations
COPY --from=build /src/dist /app
COPY LICENSE NOTICE /app/
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "/app/hub/hub.mjs"]
