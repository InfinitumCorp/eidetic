# The purpose desk's revenue worker. Declared here so the page and its CSP read the same value.
ARG VITE_REVENUE_URL=https://infinitum-revenue.infinitumcorp.workers.dev

FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages ./packages
COPY apps/admin ./apps/admin
COPY apps/reviewer/package.json ./apps/reviewer/package.json
COPY apps/api/package.json ./apps/api/package.json
RUN pnpm install --frozen-lockfile
# Build-time settings. VITE_CID_ISSUER points sign-in at a Cumulus ID mirror (one that loads in Russia).
ARG VITE_CID_ISSUER=https://id.cumuluscloud.app
ARG VITE_REVENUE_URL
ARG VITE_AMPLITUDE_API_KEY=
RUN pnpm --filter @eidetic/admin build
# The page calls VITE_REVENUE_URL, so the CSP allows that origin and nothing else. Written in here so the two
# cannot drift apart; a URL that does not parse stops the build.
RUN origin="$(node -e 'console.log(new URL(process.env.VITE_REVENUE_URL).origin)')" \
 && sed "s|__REVENUE_ORIGIN__|${origin}|" apps/admin/nginx.conf > /app/nginx.conf.template \
 && ! grep -q __REVENUE_ORIGIN__ /app/nginx.conf.template

FROM nginx:1.27-alpine
# Where nginx sends /v1/ (host:port). Set it on the container when the API is not reachable as api:43110.
# The image fills it in at start (nginx's templates step); the filter leaves nginx's own $host and $uri alone.
ENV EIDETIC_API_UPSTREAM=api:43110
ENV NGINX_ENVSUBST_FILTER=^EIDETIC_
COPY --from=build /app/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/admin/dist /usr/share/nginx/html
EXPOSE 80
