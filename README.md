# Regmon

Self-hosted browser monitor for 256 8-bit FPGA registers over openGear OGP TCP (shared server session with SSE streaming) or Web Serial, with SystemRDL bit-field decoding.

## Docker Quickstart

Run the published image directly:

```sh
docker run -d --name regmon -p 3000:3000 --restart unless-stopped ghcr.io/lomzem/regmon:latest
```

Or run with Docker Compose (recommended on Windows Docker Desktop):

```sh
docker compose up -d
```

Open `http://localhost:3000` on the host machine, or share a live target URL (with optional `?addr=0xNN` register deep link) with coworkers on the LAN:

```text
http://<windows-ip>:3000/?host=10.3.45.67&slot=14&addr=0x2A
```

Multiple coworkers viewing the same `(host, port, slot)` share a single persistent OGP TCP connection and coalesced hardware reads. Cards without `fpgara` automatically fall back to `fpgarr` register sweeps and cache the strategy per session.

### Controls & Writes

- **Settings (`⚙`)**: configure Transport (`Network | Serial` when Web Serial is available), OGP Port (`5253`), and Poll Interval (`100ms | 250ms | 1s`).
- **Baseline (`b`)**: auto-captures on first snapshot and highlights diffs in the Grid, Watch, and Inspector fields until reset.
- **Register Writes (`POST /api/write`)**: in Network mode on writable registers, stage bit toggles, Hex/Dec/Bin edits, or RDL enum selections in the Inspector and commit via OGP `fpgarw` (same-origin CSRF enforced). Read-only RDL fields (`sw=r`) stay locked.
- **Logs**: switch between timestamped `Events` (default, zero extra network traffic) and `Raw` dumps (`HH:MM:SS.mmm`).
- **History Export**: download per-register, Watch, or all-register event history and current snapshots as CSV or JSON from the Inspector or Log toolbar.

> **Trusted LAN Deployment**: Regmon exposes an unauthenticated `/api` proxy (including `POST /api/write`) for lab LANs and sends OGP admission `force=1` by default so it can recover stale frame connections. Keep it on a trusted private network (never expose directly to the public internet), set `REGMON_READ_ONLY=1` (or `--read-only`) to disable register writes, and set `REGMON_NO_FORCE=1` (or `--no-force`) if another controller must not be evicted when a frame's connection slots are full.

### Environment Variables

| Variable                      | Default   | Description                                                          |
| ----------------------------- | --------- | -------------------------------------------------------------------- |
| `HOST`                        | `0.0.0.0` | HTTP bind address                                                    |
| `PORT`                        | `3000`    | HTTP listen port                                                     |
| `REGMON_STATIC_DIR`           | `./build` | Directory serving prerendered static assets (`/app/build` in Docker) |
| `REGMON_TIMEOUT_MS`           | `2000`    | OGP command deadline in ms (`100..30000`)                            |
| `REGMON_IDLE_MS`              | `30000`   | Idle OGP TCP session eviction timeout in ms                          |
| `REGMON_NO_FORCE`             | `0`       | Set to `1` to avoid evicting an existing frame connection when full  |
| `REGMON_READ_ONLY`            | `0`       | Set to `1` (or `--read-only`) to disable `POST /api/write`           |
| `REGMON_REG_READ_CONCURRENCY` | `1`       | Pipelined `fpgarr` window width (`1..32`)                            |
| `REGMON_SSE_HEARTBEAT_MS`     | `15000`   | SSE keepalive comment interval in ms                                 |
| `REGMON_DEBUG`                | `0`       | Set to `1` to log OGP frames and diagnostics to `stderr`             |

## Development

```sh
bun install
bun run dev:server   # start Bun device server on :3000
bun run dev          # start Vite dev server (proxies /api to :3000)
bun run ci:fast      # format:check, lint, check:repo, test:server
bun run ci:thorough  # ci:fast, check, test:client (Chromium + Firefox), build, smoke:server
bun run build        # prerendered static SPA (build/) + bundled server (dist/server.js)
bun run start        # serve build/ + /api from dist/server.js
```

GitHub Actions runs `fast-ci`, `thorough-ci`, builds and smoke-tests the `linux/amd64` distroless Docker image, and publishes `ghcr.io/lomzem/regmon:latest` on pushes to `main`.
