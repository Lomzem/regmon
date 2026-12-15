- `examples/` holds UART and `fpgara` sample dumps (`tools/check-repo.ts`).

| Mistake class                                     | Enforced by                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Non-Bun tooling, lockfiles, or legacy dirs        | `tools/check-repo.ts`, `lefthook.yml`                                                                |
| `try/catch`, `any`/unsafe types, nesting > 2      | `.oxlintrc.json` (`regmon/no-try`, `typescript/no-explicit-any`, `eslint/max-depth`)                 |
| Arbitrary Tailwind values or raw hex colors       | `.oxlintrc.json` (`@shadcn/lint`), `tools/check-repo.ts`                                             |
| Unvalidated RDL, localStorage, or bridge payloads | `src/lib/rdl/parser.spec.ts`, `src/lib/monitor/persistence.spec.ts`, `src/lib/bridge/bridge.spec.ts` |
| Connection lifecycle leaks or stalled writes      | `src/lib/monitor/monitor.spec.ts`, `src/lib/serial/web-serial.spec.ts`                               |
| Broken browser UI or `ogreg` bridge behavior      | `src/routes/page.svelte.spec.ts`, `src/lib/bridge/bridge.spec.ts`                                    |
