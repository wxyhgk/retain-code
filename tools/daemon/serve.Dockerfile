# RetainCode in one container, built from this checkout: the web page, the account server and the computer
# it controls, on one port, with no relay beside it:
#
#   docker build -t kettu-serve -f tools/daemon/serve.Dockerfile .
#   docker run -d --name kettu -p 8799:8799 -v kettu:/home/node -v ~/code:/workspace kettu-serve
#
# Open port 8799 of the machine right away and make the account: the first one controls it.

FROM node:24-bookworm AS build
WORKDIR /src
RUN corepack enable
COPY . .
# Of the packages' own scripts only node-pty's addon is needed, built on the image's Node.js. The
# device helpers, for phones plugged in to the machine, are left out.
RUN pnpm install --frozen-lockfile --ignore-scripts \
  && (cd node_modules/node-pty \
    && node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js \
      rebuild --release --nodedir=/usr/local) \
  && NODE_OPTIONS=--max-old-space-size=4096 pnpm build:serve \
  && mkdir -p out/helpers /opt/kettu \
  && node tools/daemon/package.mjs --out /package --node /usr/local \
  && tar -xzf /package/kettu-daemon-*.tar.gz -C /opt/kettu --strip-components=1

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl git openssh-client procps ripgrep tini \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/kettu /opt/kettu
RUN ln -s /opt/kettu/bin/kettu /usr/local/bin/kettu \
  && mkdir /workspace \
  && chown node:node /workspace

USER node
WORKDIR /workspace
# The accounts, the computer's identity, the sessions and the agents' sign-ins.
VOLUME /home/node
EXPOSE 8799
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD kettu status > /dev/null
ENTRYPOINT ["tini", "--", "kettu"]
CMD ["serve", "--listen", "0.0.0.0:8799"]
