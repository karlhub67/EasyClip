FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY free/package.json ./
COPY free/src ./src
COPY free/public ./public
ENV DATA_DIR=/tmp/clipforge
USER node
CMD ["node", "src/server.js"]
