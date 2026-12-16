FROM oven/bun:1.4.5-alpine AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

COPY . .
RUN bun run build

FROM oven/bun:1.4.5-distroless AS runtime
WORKDIR /app

ENV NODE_ENV=production \
	HOST=0.0.0.0 \
	PORT=3000 \
	REGMON_STATIC_DIR=/app/build

COPY --from=builder /app/dist/server.js /app/server.js
COPY --from=builder /app/build /app/build

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
	CMD ["/usr/local/bin/bun", "/app/server.js", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/bun", "/app/server.js"]
