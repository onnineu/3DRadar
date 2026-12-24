FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY --from=build /app/public/ref ./public/ref
COPY --from=build /app/data ./data
RUN mkdir -p data/history data/tile-cache && chown -R node data
USER node
EXPOSE 8080
VOLUME /app/data/history
CMD ["node", "dist-server/index.js"]
