# The base image is fixed by digest; take the new digest when you update.
# --- build ---
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build
# Needed to compile better-sqlite3 when no ready-made binary fits.
RUN apk add --no-cache python3 make g++
WORKDIR /app
# Package files first, so a code change doesn't reinstall every package.
COPY package.json package-lock.json .npmrc ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY . .
# The runtime stage copies server/node_modules, so the folder must exist even when npm put everything in the root one.
RUN npm run build && npm prune --omit=dev && mkdir -p server/node_modules

# --- runtime ---
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
# Only the built app and its runtime packages are copied in, without compilers or source code.
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/migrations ./server/migrations
COPY --from=build /app/web/dist ./web/dist
# Not root (uid 1000). The mounted data folder must be writable by it.
USER node
EXPOSE 3000
# The health route also reads the database, so a broken database shows as unhealthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -Y off -qO- "http://127.0.0.1:${PORT:-3000}/health" >/dev/null || exit 1
CMD ["node", "server/dist/index.js"]
