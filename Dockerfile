FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY config.yaml ./config.yaml
COPY README.md ./README.md

ENTRYPOINT ["node", "src/cli.js"]
CMD ["/app/config.yaml"]
