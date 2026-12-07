FROM node:22-alpine3.21

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src

# non-root runtime; data dir writable for the sqlite state db
RUN mkdir -p /app/data /tmp/supernote-sync-uploads \
    && chown -R node:node /app /tmp/supernote-sync-uploads
USER node
VOLUME ["/app/data"]

EXPOSE 19080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:19080/healthz || exit 1
CMD ["node", "src/server.js"]
