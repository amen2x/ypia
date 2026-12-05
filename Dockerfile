FROM node:22-bookworm-slim AS build
WORKDIR /build
COPY backend/package*.json ./
RUN npm ci --omit=optional --no-audit
COPY backend/tsconfig*.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev --omit=optional --no-audit

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN python3 -m venv /opt/web && /opt/web/bin/pip install --no-cache-dir -r requirements.txt
COPY --from=build /build/dist backend/dist
COPY --from=build /build/node_modules backend/node_modules
COPY backend/package.json backend/
COPY backend/db/migrations backend/db/migrations
COPY backend/db/demo backend/db/demo
COPY app.py ./
COPY templates templates
COPY static static
COPY deploy/start.sh deploy/start.sh
ENV NODE_ENV=production PORTFOLIO_ONLY=true COOKIE_SECURE=true PORT=8080
USER node
ENTRYPOINT ["bash", "deploy/start.sh"]
