# Regmon

Browser tool to inspect 8-bit device registers over Web Serial or a local OGP WebSocket bridge (`ogreg command fpgara`), with SystemRDL field decoding.

Open [Regmon](https://Lomzem.github.io/regmon/) in a browser with Web Serial support, or connect through the local bridge.

## OGP WebSocket bridge

Start the bridge against an openGear frame:

```sh
bun run bridge -- --host <frame-host> --slot <1-20>
```

Optional flags: `--port <1-65535>` (default `5253`), `--timeout <duration>` (default `2s`), `--no-force`, `--listen-port <port>` (default `8765`), `--token <secret>`, `--allow-origin <origin>` (repeatable), `--ogreg-bin <path>` (default `ogreg`), `--deadline-ms <ms>` (default `10000`).

## Development

```sh
bun install
bun run dev
bun run ci:fast
bun run ci:thorough
bun run build
bun run preview
```

GitHub Actions builds and deploys the site to GitHub Pages on pushes to `main`.
