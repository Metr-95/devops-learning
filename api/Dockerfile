FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Сначала только манифесты: слой с зависимостями кешируется,
# пока package*.json не меняются — сборка быстрее.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./

# Не запускаем приложение от root: пользователь node уже есть в образе
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "server.js"]
