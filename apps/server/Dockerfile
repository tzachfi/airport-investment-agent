# Build from the repository root: docker build -f apps/server/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /app
# npm needs every workspace manifest to match the lockfile.
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci -w apps/server
COPY apps/server apps/server
RUN npm run build -w apps/server && npm prune --omit=dev -w apps/server

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/server/package.json ./apps/server/
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/db ./apps/server/db
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" || exit 1
CMD ["node", "apps/server/dist/api/server.js"]
