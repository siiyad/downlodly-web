# Constraints

Last reviewed: 2026-12-07

## Floor (always enforced)
- No new suppression comments (`@ts-ignore`, `eslint-disable`, `# noqa`, `# type: ignore`).
- No unimplemented stubs (`throw new Error("Not implemented")`, empty `catch {}`).
- No skipped or deleted tests.
- No secrets in source control.
- All external URLs validated against SSRF (no private/loopback/link-local IPs).

## Enforced with numbers
| Dimension | Rule | Checked by | Runs at |
|---|---|---|---|
| Backend Tests | 100% pass | `pytest -v` | every backend slice |
| Frontend Types | Zero type errors | `npx tsc --noEmit` | every frontend edit |
| Frontend Lint | Zero lint errors | `npm run lint` | every frontend edit |
| Frontend Build | Clean production build | `npm run build` | task end |
| UI Floor | 0 Hallmark Floor FAIL | `node sloplint.mjs ... --scope app` | task end |
