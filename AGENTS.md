# AGENTS.md

Instructions for AI agents (and people) changing this repository. For using p-x402 as a buyer or a seller, read [`docs/for-agents.md`](docs/for-agents.md) instead.

p-x402 implements x402 v2 with Pix as the payment rail: an API answers `402 Payment Required` with a Pix charge, the client pays and retries with `PAYMENT-SIGNATURE`, and gets `200` with a `PAYMENT-RESPONSE` receipt. Most prose in the repository is Brazilian Portuguese; code, comments and commit messages are English.

## Layout

| Path | What it is | Runtime rule |
|---|---|---|
| `packages/core` | x402 types and Zod v4 schemas, header codec, `Px402Error` and the error codes, BR Code parser, requirement matching, credit proofs (Ed25519) | web standards only |
| `packages/psp` | `PixProvider` interface, AbacatePay adapter, in-memory mock PSP, webhook parser | web standards only |
| `packages/server` | framework-free paywall (`createPaywall`) and the Hono adapter (`@p-x402/server/hono`) | web standards only |
| `packages/client` | `wrapFetch` with spending policy; `simulatePayer`, `terminalPayer` | web standards only |
| `apps/facilitator` | Hono app: `/pix/charges`, `/verify`, `/settle`, `/supported`, `/webhooks/pix`, `/credit/*`; stores in memory and `bun:sqlite` | may use Bun |
| `apps/demo-server`, `apps/demo-client` | example seller and buyers; the terminal demos | may use Bun |
| `apps/demo-web` | the public demo (Fly.io): per-call Pix, and a prepaid credit tab behind `DEMO_CREDIT=on` | may use Bun |
| `apps/site` | builds the documentation part of p-x402.com from the Markdown: `docs/docs/`, `docs/llms.txt`, `docs/llms-full.txt`, `docs/sitemap.xml` | may use Bun |
| `sdks/python` | Python SDK, package `p-x402`, import `px402`; client and server, no prepaid credit | Python 3.9+, `httpx` |
| `examples/interop` | Python × TypeScript round trips | |
| `spec/test-vectors` | language-neutral vectors generated from the TypeScript code | |
| `docs/` | documentation (`*.md`) and the landing page `docs/index.html` | see rules |

All TypeScript packages are private workspace packages; nothing is published to npm or PyPI.

## Commands

Run from the repository root. Bun 1.3 or later; `bun run site` needs Bun 1.3.8 or later (it uses `Bun.markdown`).

| Task | Command |
|---|---|
| install | `bun install` |
| all TypeScript tests | `bun test` |
| types (also checks `packages/*/src` without Bun types) | `bun run typecheck` |
| lint and format check (Biome) | `bun run lint` |
| fix formatting | `bun run format` |
| Python tests (creates `sdks/python/.venv` on first run) | `bun run test:python` |
| regenerate the test vectors | `bun run vectors` |
| rebuild the site docs, `llms.txt`, `llms-full.txt` and sitemap | `bun run site` |
| check the landing page deploy config | `bunx wrangler deploy --dry-run` |
| end-to-end demo, mock PSP | `bun run demo:local` |
| prepaid credit demo | `bun run demo:credit` |
| Python × TypeScript | `bun run interop` |

One test file, or tests whose name matches:

```bash
bun test packages/client/test/wrap-fetch.test.ts
```

```bash
bun test -t "settlement_pending"
```

```bash
bun run test:python -k codec
```

Arguments after `test:python` go to pytest. Tests are fast and deterministic: time is injected (`now`), the PSP is the mock, and services are called through `app.fetch` without opening ports. Start reading at `apps/demo-client/test/round-trip.test.ts`.

Before you open a pull request: `bun run lint`, `bun run typecheck`, `bun test`, `bun run test:python`, and `bunx wrangler deploy --dry-run` if you touched `docs/` or `wrangler.jsonc`.

## Rules that are easy to break

1. **Protocol changes regenerate the vectors.** Any change to a schema, the header codec, requirement matching, the paywall's answers, the client's behaviour or the error codes: run `bun run vectors` and commit the JSON. `bun test` fails while the committed files differ from the generator. Never edit `spec/test-vectors/*.json` by hand.
2. **Error codes are public API.** Never rename or reuse one. A new code is appended in three places, in the same order: `PX402_ERROR_CODES` in `packages/core/src/errors.ts`, `MEANINGS` in `spec/test-vectors/generator/error-codes.ts`, and the `PX402_ERROR_CODES` tuple in `sdks/python/src/px402/errors.py`. Then `bun run vectors` and `bun run test:python`.
3. **The name is "p-x402".** Never "pix402", in prose, identifiers, branch names or commits. Existing identifiers `px402`, `Px402Error` and the `PX402_*` variables stay as they are.
4. **Libraries use web standards only.** `packages/*/src` may use `fetch`, `Request`, `Response`, `URL`, WebCrypto and timers, not Bun or Node APIs. `bun run typecheck` checks them with `tsconfig.lib.json` (`types: []`). Bun APIs belong in `apps/`.
5. **Never commit secrets.** No `.env`, no AbacatePay keys (`abc_dev_…`, `abc_prod_…`), no merchant tokens, no webhook secrets. Do not open `.env`. Tests use fixed fictitious values.
6. **Prepaid credit is off by default.** With no `credit` option in the facilitator, the route and `wrapFetch`, the per-call path must behave exactly as before. `docs/prepaid-credit.md` is the credit contract; code and tests cite its section numbers, so do not renumber them.
7. **Only a 2xx handler answer is settled.** Keep the order verify → handler → settle (debit → handler → reverse for credit). Changing it changes who loses money when something fails.
8. **`docs/` is published, and `main` deploys itself.** Every push to `main` deploys p-x402.com through Cloudflare Workers Builds, with no manual step. `wrangler.jsonc` serves `docs/` as the landing page at p-x402.com; `docs/.assetsignore` keeps the `*.md` at the top of `docs/` out. Any other file you add there goes online. `docs/docs/`, `docs/llms.txt`, `docs/llms-full.txt` and `docs/sitemap.xml` are generated by `bun run site`: never edit them by hand, rerun it after changing a published document or the root `llms.txt`, and add a new public document to `PAGES` in `apps/site/src/build.ts`.
9. **Files owned by others.** `docs/index.html`, `docs/en/index.html` (keep it in step with the Portuguese page), `docs/roteiro-video*.md`, `DESIGN.md` and the videos belong to the landing and video work. `.claude/skills/` holds third-party skills. Do not edit them as a side effect.
10. **Commits.** One line, lowercase, English.

## Where each change belongs

| Change | Where | Also update |
|---|---|---|
| a field, header or validation rule | `packages/core/src/schemas.ts`, `codec.ts` | vectors; the Python models in `sdks/python/src/px402/models.py`; `docs/protocolo.md` |
| an error code | see rule 2 | `docs/protocolo.md`, `docs/for-agents.md` |
| what the facilitator checks | `apps/facilitator/src/checks.ts` | `apps/facilitator/test/app.test.ts` |
| a facilitator route or option | `apps/facilitator/src/app.ts`, `config.ts` | `docs/facilitator.md` |
| storage | `apps/facilitator/src/store.ts` and both stores | `apps/facilitator/test/store.test.ts` runs both |
| a PSP | a new `PixProvider` in `packages/psp/src/` | wire it in `apps/facilitator/src/config.ts` |
| the seller paywall | `packages/server/src/index.ts` (core), `hono.ts` (adapter) | the Python paywall in `sdks/python/src/px402/server/`; paywall vectors |
| the buyer | `packages/client/src/wrap-fetch.ts`, `payers.ts` | the Python client in `sdks/python/src/px402/client.py`; client transcripts |
| prepaid credit | `packages/*/src/credit.ts`, `apps/facilitator/src/credit.ts` | `docs/prepaid-credit.md`; `spec/test-vectors/generator/credit.ts` |
| the public demo | `apps/demo-web` | `apps/demo-web/README.md` |
| documentation | `README.md` (overview), `docs/*.md` | `llms.txt` lists every document; `bun run site` |

## Documentation map

- `README.md`: overview for a first-time reader.
- `docs/inicio-rapido.md`: quickstart (Portuguese).
- `docs/protocolo.md`: headers, fields, endpoints, error codes, flow rules (Portuguese).
- `docs/arquitetura.md`: components and sequence diagrams (Portuguese).
- `docs/facilitator.md`: environment variables, stores, webhook, limits, personal data (Portuguese).
- `docs/prepaid-credit.md`: credit guide and contract (English).
- `docs/for-agents.md`: paying or selling through p-x402, for agents (English).
- `spec/test-vectors/README.md`: how to consume the vectors (English).
