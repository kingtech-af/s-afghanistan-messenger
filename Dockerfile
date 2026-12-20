FROM node:24-alpine

WORKDIR /app
COPY package.json ./
# Zero npm dependencies — nothing to install, image stays tiny.
COPY src ./src

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_FILE=/data/db.json

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "src/server.js"]
