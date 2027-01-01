# Metaserver (game server) image. Node 26 (LTS) for the built-in node:sqlite (see .nvmrc). Node built-ins only at
# runtime: there are no production dependencies to install.
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:26-slim
ENV NODE_ENV=production \
    METASERVER_DATA_DIR=/data
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist ./dist
# The database, films and captures live in /data - bind-mount a host directory there
# (owned by uid 1000, the "node" user) so they outlive the container.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
CMD ["node", "dist/index.js"]
