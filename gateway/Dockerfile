# Recall gateway. Build from the repository root (the gateway reuses the
# extension's matcher in src/lib):
#   docker build -f gateway/Dockerfile -t recall-gateway .
#   docker run -p 8787:8787 -v recall-data:/data recall-gateway
# Then open http://localhost:8787. Or use docker compose (docker-compose.yml).
FROM node:22-slim
WORKDIR /app
COPY src/lib ./src/lib
COPY gateway/package.json gateway/package-lock.json ./gateway/
RUN cd gateway && npm ci --omit=dev && npm cache clean --force
COPY gateway/bin ./gateway/bin
COPY gateway/src ./gateway/src
COPY gateway/public ./gateway/public
COPY gateway/scripts ./gateway/scripts
COPY gateway/recall.config.example.json ./gateway/
# PORT (set by Render, Railway, Heroku-style hosts) wins; otherwise 8787.
ENV RECALL_HOST=0.0.0.0 RECALL_DATA_DIR=/data NODE_ENV=production
# Runs as root on purpose: hosted disks (Render, Railway, Fly volumes) are
# mounted root-owned, and the gateway must be able to write its database there.
RUN mkdir -p /data
VOLUME /data
EXPOSE 8787
WORKDIR /app/gateway
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||process.env.RECALL_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "bin/recall-gateway.js", "start"]
