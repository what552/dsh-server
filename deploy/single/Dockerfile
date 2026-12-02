ARG RUNTIME_IMAGE=node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY build.mjs ./
COPY packages ./packages
COPY bundled ./bundled
COPY src ./src
RUN npm run build && npm pack ./packages/plugin --pack-destination /tmp && mv /tmp/dsh-server-plugin-*.tgz /tmp/harness-plugin.tgz

FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS platform
WORKDIR /opt/harness
COPY --from=build /build/packages/server/dist/platform.js ./platform.js
RUN install -d -m 0700 -o node -g node /data /security /instance
USER node
CMD ["node", "platform.js"]

FROM ${RUNTIME_IMAGE} AS harness
COPY --from=build /tmp/harness-plugin.tgz /opt/harness-plugin.tgz
COPY --from=build /build/packages/server/dist/worker.js /opt/harness-worker.mjs
RUN install -d -m 0700 -o node -g node /instance /instance/home /instance/workspace /instance/run
WORKDIR /instance/workspace
USER node
CMD ["node", "/opt/harness-worker.mjs"]
