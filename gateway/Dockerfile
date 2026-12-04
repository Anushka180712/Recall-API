# Recall gateway. Build from the repository root:
#   docker build -f gateway/Dockerfile -t recall-gateway .
#   docker run -p 8787:8787 -e ANTHROPIC_API_KEY -e OPENAI_API_KEY -e RECALL_ADMIN_TOKEN -v recall-data:/data recall-gateway
FROM node:22-slim
WORKDIR /app
# The gateway reuses the extension's matcher (src/lib), so both are copied.
COPY src/lib ./src/lib
COPY gateway/package.json gateway/package-lock.json ./gateway/
RUN cd gateway && npm ci --omit=dev
COPY gateway ./gateway
ENV RECALL_HOST=0.0.0.0 RECALL_PORT=8787 RECALL_DATA_DIR=/data NODE_ENV=production
VOLUME /data
EXPOSE 8787
USER node
WORKDIR /app/gateway
CMD ["node", "bin/recall-gateway.js", "start"]
