FROM node:22-alpine
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.json ./
COPY packages ./packages
COPY apps/api ./apps/api
COPY scripts ./scripts
RUN pnpm install --frozen-lockfile
ENV NODE_ENV=production
ENV PORT=43110
# Inside a container the API must listen on every interface for a published port to reach it; who can reach it is
# decided where the port is published (docker run -p / compose ports). Outside a container demo mode keeps 127.0.0.1.
ENV API_BIND_ADDRESS=0.0.0.0
ENV MIGRATIONS_DIR=/app/apps/api/migrations
ENV BIOMETRIC_STORE_PATH=/data/templates
# Run as the image's unprivileged node user (uid 1000). It owns the sealed template store and the settings directory.
# A named volume mounted at /data/templates takes this ownership on first use; a bind mount must be writable by uid 1000.
RUN mkdir -p /data/templates /app/data && chown -R node:node /data /app/data && chmod 700 /data/templates
USER node
EXPOSE 43110
# /v1/health answers 503 when the database is down, so the container reports unhealthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||43110)+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Node runs as PID 1 itself (not under pnpm), so docker stop's SIGTERM reaches the graceful-shutdown handler.
WORKDIR /app/apps/api
CMD ["node", "--import", "tsx", "src/main.ts"]
