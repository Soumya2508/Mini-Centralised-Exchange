# The backend: exchange + REST, and the independent projector.
#
# One image, two entry points. They share a build, which keeps the two
# processes provably the same code - a projector built separately could drift
# from the writer whose log it reads.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund
COPY src ./src
COPY test ./test
COPY bench ./bench
COPY demos ./demos
COPY experiments ./experiments
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund
COPY --from=build /app/build ./build

# An unprivileged user, and a data directory it owns. The WAL lives on a
# volume mounted here.
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
CMD ["node", "build/src/http/main.js", "--wal", "/data/wal", "--port", "8080"]
