FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages ./packages
COPY apps/reviewer ./apps/reviewer
COPY apps/admin/package.json ./apps/admin/package.json
COPY apps/api/package.json ./apps/api/package.json
RUN pnpm install --frozen-lockfile
# Build-time settings. VITE_CID_ISSUER points sign-in at a Cumulus ID mirror (one that loads in Russia).
ARG VITE_CID_ISSUER=https://id.cumuluscloud.app
ARG VITE_AMPLITUDE_API_KEY=
RUN pnpm --filter @eidetic/reviewer build

FROM nginx:1.27-alpine
# Where nginx sends /v1/ (host:port). Set it on the container when the API is not reachable as api:43110.
# The image fills it in at start (nginx's templates step); the filter leaves nginx's own $host and $uri alone.
ENV EIDETIC_API_UPSTREAM=api:43110
ENV NGINX_ENVSUBST_FILTER=^EIDETIC_
COPY apps/reviewer/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/reviewer/dist /usr/share/nginx/html
EXPOSE 80
