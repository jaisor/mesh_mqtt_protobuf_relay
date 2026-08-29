# syntax=docker/dockerfile:1

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# The config lives on a mounted volume, not in the image.
ENV RELAY_CONFIG=/config/config.yaml

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Somewhere to mount config.yaml, owned by the user we drop to.
RUN mkdir -p /config && chown node:node /config
USER node
VOLUME ["/config"]

# Fails the build if the image cannot even parse its own CLI.
RUN node src/cli.js --version

ENTRYPOINT ["node", "/app/src/cli.js"]
CMD ["run"]
