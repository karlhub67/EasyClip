FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
ENV PORT=7860 DATA_DIR=/tmp/clipforge
USER node
CMD ["node", "src/server.js"]
