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
# HRVST usage endpoint (https://<hrvst host>/v1/usage). Empty: the desk collects nothing and the CSP is unchanged.
ARG VITE_HRVST_USAGE_URL=
RUN pnpm --filter @eidetic/admin build
# The page calls VITE_REVENUE_URL, so the CSP allows that origin and nothing else. Written in here so the two
# cannot drift apart; a URL that does not parse stops the build. The HRVST placeholder is replaced together with
# the space after it, so an unset VITE_HRVST_USAGE_URL leaves single spaces between the CSP sources.
RUN origin="$(node -e 'console.log(new URL(process.env.VITE_REVENUE_URL).origin)')" \
 && hrvst="$(node -e 'const u=process.env.VITE_HRVST_USAGE_URL; console.log(u ? new URL(u).origin : "")')" \
 && sed -e "s|__REVENUE_ORIGIN__|${origin}|" -e "s|__HRVST_ORIGIN__ |${hrvst:+${hrvst} }|" apps/admin/nginx.conf > /app/nginx.conf.template \
 && ! grep -q -e __REVENUE_ORIGIN__ -e __HRVST_ORIGIN__ /app/nginx.conf.template

FROM nginx:1.27-alpine
# Where nginx sends /v1/ (host:port). Set it on the container when the API is not reachable as api:43110.
# The image fills it in at start (nginx's templates step); the filter leaves nginx's own $host and $uri alone.
ENV EIDETIC_API_UPSTREAM=api:43110
ENV NGINX_ENVSUBST_FILTER=^EIDETIC_
COPY --from=build /app/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/admin/dist /usr/share/nginx/html
EXPOSE 80
