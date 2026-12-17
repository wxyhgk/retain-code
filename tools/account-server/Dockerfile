# The self-hosted account service and the web client it serves, built from this checkout:
#   docker build -f tools/account-server/Dockerfile .
FROM node:24-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
# The build only bundles, so no package has to set itself up.
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm build:account-server

FROM node:24-slim
COPY --from=build /src/out/account-server /opt/kettu-account
COPY LICENSE LICENSE-EXCEPTION /usr/share/doc/kettu-account/
RUN install -d -o node -g node -m 0700 /data && install -d -o node -g node -m 0755 /keys
USER node
ENV NODE_ENV=production \
    KETTU_ACCOUNT_DATA=/data \
    KETTU_ACCOUNT_RELAY_KEYS=/keys/relay-keys.json \
    KETTU_ACCOUNT_LISTEN=0.0.0.0:8799
VOLUME ["/data", "/keys"]
EXPOSE 8799
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8799/api/v1/server').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/opt/kettu-account/kettu-account.mjs"]
