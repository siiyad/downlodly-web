# Constraints

Last reviewed: 2026-12-26

## Floor (always enforced)
- No new suppression comments (`@ts-ignore`, `eslint-disable`, `# noqa`, `# type: ignore`).
- No unimplemented stubs (`throw new Error("Not implemented")`, empty `catch {}`).
- No skipped or deleted tests.
- No secrets in source control.
- All external URLs validated against SSRF (no private/loopback/link-local IPs).
- Local helper binds strictly to `127.0.0.1` (never `0.0.0.0` or `::`); `docker-compose.yml` publishes loopback-only host bindings (`127.0.0.1:17860:17860`, `127.0.0.1:3000:3000`).
- Local helper rejects non-loopback `Host` headers and non-allowlisted or wildcard `Origin` headers.
- Pairing tokens arrive via URL fragment (`#helper_token=...&port=...`), validate strictly (`port` `1024–65535`, token `/^[A-Za-z0-9_-]{32,256}$/`), persist only in helper mode, and are stripped immediately via `history.replaceState`.
- No unprompted cross-origin loopback requests on cold load while unpaired.
- `cookies.txt` is exposed only in helper mode, stays strictly in memory (never `localStorage`, history, or logs), and is never sent to proxy/Vercel routes.
- Pairing and job tokens are never placed in download URL query strings in helper mode (use `POST /api/jobs/{id}/download-ticket`).
- CSP must stay strict (no `*` wildcards in `connect-src`; keep `connect-src 'self' http://127.0.0.1:* http://localhost:*` and `img-src 'self' blob: data:`).
- `frontend/src/app/api/**` and `frontend/src/lib/backend.ts` remain intact for proxy mode and Docker Compose.

## Enforced with numbers
| Dimension | Rule | Checked by | Runs at |
|---|---|---|---|
| Backend Tests | 100% pass | `pytest -v` | every backend slice |
| Frontend Types | Zero type errors | `npx tsc --noEmit` (helper & proxy) | every frontend edit |
| Frontend Lint | Zero lint errors | `npm run lint` (helper & proxy) | every frontend edit |
| Frontend Build | Clean production build | `npm run build` (helper & proxy) | task end |
| UI Floor | 0 Hallmark Floor FAIL | `node sloplint.mjs ... --scope app` | task end |
