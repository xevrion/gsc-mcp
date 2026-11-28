FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
# Needs GSC_HTTP_TOKEN, plus GSC_SERVICE_ACCOUNT (JSON or a mounted file path) for real data.
CMD ["node", "dist/index.js", "serve", "--http", "--host", "0.0.0.0", "--port", "3000"]
