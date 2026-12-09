FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium ca-certificates fonts-noto-core fonts-noto-color-emoji fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium PUPPETEER_SKIP_DOWNLOAD=1
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
EXPOSE 7860
CMD ["node", "server.js"]
