# Regmon

A browser tool to inspect 8-bit device registers through Web Serial. Load a SystemRDL file to decode register fields.

[Open Regmon](https://Lomzem.github.io/regmon/). Use a browser with Web Serial support.

Run locally:

```sh
bun install
bun run dev
```

Build and preview the static site:

```sh
bun run build
bun run preview
```

GitHub Actions builds and deploys the site to GitHub Pages on each push to `main`.
