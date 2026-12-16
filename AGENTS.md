- `examples/` holds UART and `fpgara` sample dumps (`tools/check-repo.ts`).

| Mistake class                                        | Enforced by                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Non-Bun tooling, lockfiles, or legacy dirs           | `tools/check-repo.ts`, `lefthook.yml`                                                                                                 |
| `try/catch`, `any`/unsafe types, nesting > 2         | `.oxlintrc.json` (`regmon/no-try`, `typescript/no-explicit-any`, `eslint/max-depth`)                                                  |
| Arbitrary Tailwind values or raw hex colors          | `.oxlintrc.json` (`@shadcn/lint`), `tools/check-repo.ts`                                                                              |
| UI prose, subtitles, or RDL warning displays         | `tools/ui-prose.ts`, `tools/ui-prose.spec.ts`, `tools/check-repo.ts`                                                                  |
| Feature boundary, server-in-browser, or legacy leaks | `tools/feature-boundaries.ts`, `tools/feature-boundaries.spec.ts`, `tools/check-repo.ts`                                              |
| Unvalidated RDL, localStorage, or bridge payloads    | `src/lib/features/register-map/parser.spec.ts`, `src/lib/features/monitor/preferences.spec.ts`, `src/lib/contracts/contracts.spec.ts` |
| Connection lifecycle leaks or stalled writes         | `src/lib/features/device-session/session.spec.ts`, `src/lib/features/device-session/serial.spec.ts`                                   |
| Broken browser UI or direct OGP bridge behavior      | `src/routes/page.svelte.spec.ts`, `src/lib/features/bridge-service/server.spec.ts`, `tools/smoke-bridge-bundle.ts`                    |
