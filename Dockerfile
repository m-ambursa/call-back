FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev
COPY src ./src
USER node
EXPOSE 3000
# Apply any new migrations, then serve.
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && exec node --import tsx src/server/main.ts"]
