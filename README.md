# Regmon

Browser tool to inspect 256 8-bit device registers over Web Serial or a local OGP TCP-to-WebSocket bridge, with SystemRDL bit-field decoding.

Open [Regmon](https://Lomzem.github.io/regmon/) in a browser with Web Serial support, or connect through the standalone bridge.

## OGP Bridge

The bridge connects directly to an openGear frame over OGP TCP and serves register snapshots to `127.0.0.1` over WebSocket. No `ogreg` binary or repository clone is required.

Run the hosted standalone bundle:

```sh
curl -fsSLo regmon-bridge.js https://lomzem.github.io/regmon/bridge.js
bun regmon-bridge.js --host <frame-host> --slot <1-20>
```

Or run from a local checkout:

```sh
bun run bridge -- --host <frame-host> --slot <1-20>
```

Optional flags: `--port <1-65535>` (default `5253`), `--timeout <ms>` (default `2000`, range `100..30000`), `--listen-port <port>` (default `8765`), `--allow-origin <origin>` (repeatable), `--no-force` (do not evict an existing frame connection when full), `--debug` (log OGP frames and connection diagnostics to `stderr`). Localhost origins (`http://localhost:*`, `http://127.0.0.1:*`) and `https://lomzem.github.io` are allowed by default for the read-only `fpgara` command.

## Development

```sh
bun install
bun run dev
bun run ci:fast
bun run ci:thorough
bun run bench
bun run build
bun run preview
```

GitHub Actions runs fast CI, thorough CI (including `smoke:bridge`), and deploys the static site with `/bridge.js` to GitHub Pages on pushes to `main`.
