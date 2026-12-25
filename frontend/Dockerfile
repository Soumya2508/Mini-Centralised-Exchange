# The terminal, built to static files and served by the reverse proxy.
#
# The proxy serves the app AND forwards /api to the exchange, so the browser
# only ever talks to one origin. That is why the application needs no CORS
# configuration and no API base URL: it calls same-origin /api paths.
FROM node:22-alpine AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json* ./
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund
COPY frontend/tsconfig.json frontend/tsconfig.test.json frontend/vite.config.ts frontend/index.html ./
COPY frontend/src ./src
RUN npm run build

FROM nginx:1.27-alpine AS runtime
COPY --from=build /app/dist /usr/share/nginx/html
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
