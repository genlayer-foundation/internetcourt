# Integrations

How this repo talks to the outside world. Internal structure is not in scope (see ARCHITECTURE.md); which systems exist and who owns what data is cluster-level (see the parent CLAUDE.md).

Monorepo. Four deployable/runnable units, each with a different external surface:

| App | What it is | Runs where |
|---|---|---|
| `frontend` | Next.js 16 marketing/content site, i18n, fully static content | Vercel, `internetcourt.org` / `staging.internetcourt.org` |
| `bridge/service` | LayerZero V2 relay daemon, both directions | Railway (`bridge/service/railway.toml`) |
| `mcp` | stdio MCP server, read + tx-preparation tools over Base | run locally by an MCP client, not hosted |
| `contracts` | GenLayer intelligent contracts, Solidity on Base/zkSync, deploy + test scripts | developer machines and CI |

`bridge/service` is the only long-running networked process in the repo.

## Outbound: we call them

### GenLayer (chain, JSON-RPC + intelligent contract deploy)
- **App**: `bridge/service`
- **Direction**: read/write
- **Transport**: JSON-RPC
- **Auth**: `RELAY_PRIVATE_KEY` (raw hex signing key, loaded into `createAccount`); the read-only client in the reverse direction is unauthenticated
- **Endpoint**: `${GENLAYER_RPC_URL}` (`.env.example` sets `https://studio.genlayer.com/api`). `genlayer-js` client is pinned to the `studionet` chain preset regardless of the endpoint value
- **Cadence**: writes on each `DisputeRequested` event seen on Base; reads every `${GL_RELAY_CRON}` (default `*/5 * * * *`)
- **We consume**: `deployContract` tx hash and finalization status, oracle contract address, oracle verdict and reasoning read out of contract state, plus `BridgeSender.get_message_hashes` / `get_message`
- **Degrades**: deploy failure is caught per case, logged, and the case is NOT marked processed, so it retries on the next poll. Finalization polls for at most 6 minutes then gives up with an error log and no retry. Verdict-state reads are best-effort with a 15s timeout and a warning on failure
- **Code**: `bridge/service/src/relay/EvmToGenLayer.ts:118` (client), `:202` (`deployContract`), `:276` (raw `gen_call` state read), `bridge/service/src/relay/GenLayerToEvm.ts:131` (`get_message_hashes`)

### Base Sepolia (chain, EVM JSON-RPC)
- **App**: `bridge/service`
- **Direction**: read
- **Transport**: JSON-RPC
- **Auth**: none (read-only provider, no signer bound)
- **Endpoint**: `${BASE_RPC_URL}` (`.env.example` sets `https://sepolia.base.org`)
- **Cadence**: every `${EVM_POLL_INTERVAL}` ms (default 5000), single-flight (a poll is skipped if the previous one is still running)
- **We consume**: `eth_blockNumber`, `DisputeRequested(address,uint256)` logs from `InternetCourtFactory`, and per-case `getOracleType()` / `getOracleArgs()` view calls
- **Degrades**: poll errors are caught and logged in the interval handler, the loop continues, and `lastBlock` is not advanced, so the window is re-scanned. First poll looks back 2000 blocks (~60 min), so a short outage self-heals; a longer one silently drops events older than that window
- **Code**: `bridge/service/src/relay/EvmToGenLayer.ts:114` (provider), `:133` (`queryFilter`), `:165` (oracle type/args reads)

### zkSync Era Sepolia + LayerZero V2 (chain, signed txs)
- **App**: `bridge/service`
- **Direction**: write (plus a read for the fee quote and replay check)
- **Transport**: on-chain tx
- **Auth**: `RELAY_PRIVATE_KEY` (`ethers.Wallet`). The wallet must hold `CALLER_ROLE` on `BridgeForwarder` and ETH on zkSync for gas and LayerZero fees
- **Endpoint**: `${ZKSYNC_RPC_URL}` (`.env.example` sets `https://sepolia.era.zksync.dev`), contract `${BRIDGE_FORWARDER_ADDRESS}`, methods `isHashUsed`, `quoteCallRemoteArbitrary`, `callRemoteArbitrary`
- **Cadence**: `${GL_RELAY_CRON}`, default every 5 minutes
- **We consume**: `nativeFee` from the LayerZero quote, `isHashUsed` replay flag, tx receipt block/gas
- **Degrades**: per-message try/catch, error logged, and the message stays in `BridgeSender` so the next cron run retries. No backoff and no alerting. If the relay wallet runs out of ETH every message fails silently apart from the log line
- **Code**: `bridge/service/src/relay/GenLayerToEvm.ts:114` (provider/wallet), `:170` (`isHashUsed`), `:216` (fee quote), `:227` (`callRemoteArbitrary`)

### Base / Base Sepolia (chain, read + calldata construction)
- **App**: `mcp`
- **Direction**: read (write tools return unsigned calldata only, they never broadcast)
- **Transport**: JSON-RPC (viem `createPublicClient`)
- **Auth**: none. No signer exists in this app
- **Endpoint**: `${RPC_URL}` (default `https://sepolia.base.org`), chain selected by `${CHAIN}` (`base` else `baseSepolia`)
- **Cadence**: per tool call
- **We consume**: `InternetCourtFactory.nextAgreementId` / `agreements(id)` and the full `Agreement` view surface (status, parties, statement, guidelines, verdict, reasoning, escrow, deadlines, evidence)
- **Degrades**: unhandled. RPC errors propagate out of the tool handler; only the zero-address case is handled explicitly and returned as `isError`
- **Code**: `mcp/src/tools.ts:18` (client), `:73` (`get_case`), `:114` (`list_cases`), `:206` (`prepare_create_case` calldata)

### Anthropic API (vendor)
- **App**: `frontend`
- **Direction**: write (prompt) / read (completion)
- **Transport**: HTTP REST via `@anthropic-ai/sdk`
- **Auth**: `ANTHROPIC_API_KEY` (read implicitly by the SDK constructor, never passed explicitly)
- **Endpoint**: SDK default (`api.anthropic.com`), `messages.create`, model `${TRANSLATE_MODEL}` (default `claude-haiku-4-5-20251001`)
- **Cadence**: build time only. `prebuild` runs `scripts/translate.mjs` then `scripts/translate-blog.mjs` before every `next build`. Requests are made only for strings whose English source hash changed, against a committed cache (`messages/.translation-cache.json`)
- **We consume**: translated UI strings and translated MDX blog frontmatter + body
- **Degrades**: if `ANTHROPIC_API_KEY` is unset the scripts log "offline mode", reuse cache plus existing locale files, warn about gaps, and exit 0, so the build still succeeds with English fallbacks. `--check` mode makes no API calls and exits 1 on gaps
- **Code**: `frontend/scripts/translate.mjs:47` (key), `:184` (client), `:218` (`messages.create`); `frontend/scripts/translate-blog.mjs:62`, `:164`, `:200`

### Vercel (deploy target)
- **App**: `frontend`
- **Direction**: write
- **Transport**: Vercel Git integration (GitHub app on `genlayer-foundation/internetcourt`)
- **Auth**: the Vercel GitHub app; no tokens in this repo
- **Endpoint**: Vercel project `internetcourt` (Root Directory `frontend`, production branch `main`)
- **Cadence**: every push. `main` builds PRODUCTION (internetcourt.org); other branches build previews. Also every call of a Deploy Hook (see Inbound)
- **We consume**: nothing; write-only. Local CLI link lives in the gitignored `.vercel/project.json` at the repo root
- **Degrades**: the Vercel build fails and the previous deployment keeps serving. A failed skill sync fails the build (see below), so production never ships without a skill
- **Code**: none in this repo. The old `.github/workflows/deploy.yml` (CLI deploy to prod on push to `main`) was removed on 2026-12-07 because it duplicated every production build of the Git integration

### GitHub codeload: published skill package (build-time fetch)
- **App**: `frontend`
- **Direction**: read
- **Transport**: HTTPS GET of a `.tar.gz` (plus one best-effort GitHub REST call to resolve the commit sha)
- **Auth**: none (public repo)
- **Endpoint**: `https://codeload.github.com/${INTERNET_COURT_SKILL_REPO}/tar.gz/${INTERNET_COURT_SKILL_REF}` (defaults `internet-court/internet-court-skill` @ `main`, same convention as `mcp/lib/skill-source.ts`); `https://api.github.com/repos/<repo>/commits/<ref>` for the manifest
- **Cadence**: every `npm run build` (`prebuild`), so every Vercel build and every CI `vercel build`; also `npm run dev` (`predev`, soft mode)
- **We consume**: the whole published skill tree. `SKILL.md` is written to `public/skill.md`; everything else (`integrations/`, `vendored/`, `skills-lock.json`, `README.md`, `LICENSE`, `NOTICE.md`, `openclaw.plugin.json`) to `public/<same path>` so the relative links in `skill.md` resolve. Dotfiles are skipped. All outputs are gitignored and listed in `public/.skill-sync.json` (repo, ref, commit, file list)
- **Degrades**: the BUILD FAILS (exit 1) on network error, non-200, a missing or suspiciously small `SKILL.md` (< 4 KB), or a missing `skills-lock.json`. Never ships a stale or empty skill. In `predev` (`--soft`) it only warns and keeps the last synced copy. A new top-level entry in the skill repo is synced but logs a warning (add it to `.gitignore` and the middleware matcher). Refuses to overwrite a file the site itself ships
- **Code**: `frontend/scripts/sync-skill.mjs:116`, `frontend/package.json:7`

### Vercel Blob (vendor, asset host)
- **App**: `frontend`
- **Direction**: read (by the visitor's browser, not by our server)
- **Transport**: HTTP REST
- **Auth**: none (public blob URL)
- **Endpoint**: `https://x1sz5emmhghfuyj2.public.blob.vercel-storage.com/internet-court-launch.mp4`
- **Cadence**: per page view of the launch-video blog post
- **We consume**: the launch video, hardcoded per locale. The local copy under `public/video/*.mp4` is gitignored, so this host is the only source in a clean checkout
- **Degrades**: the `<Video>` element fails to load; the rest of the page renders
- **Code**: `frontend/src/content/blog/en/launch-video.mdx:10` (and the same line in `es`, `ko`, `ru`, `zh`)

### IPFS gateway (public infrastructure, called from inside a GenLayer contract)
- **App**: `contracts`
- **Direction**: read
- **Transport**: HTTP REST, issued by GenLayer validators during non-deterministic execution (`gl.nondet.web.get`)
- **Auth**: none
- **Endpoint**: `https://ipfs.io/ipfs/<cid>` (gateway hardcoded, CIDs come from constructor args)
- **Cadence**: once per `ShipmentDeadlineCourt` oracle deployment, inside the jury's non-deterministic block
- **We consume**: two court-sheet images, passed to the LLM as evidence
- **Degrades**: a non-200 or empty body is recorded as "NOT RETRIEVABLE" in the fetch notes handed to the jury, and evaluation proceeds with fewer images rather than failing
- **Code**: `contracts/bridge/ShipmentDeadlineCourt.py:52` (gateway), `:112` and `:119` (`gl.nondet.web.get`)

### GenLayer LLM backend (via the GenVM, not called directly)
- **App**: `contracts`
- **Direction**: write (prompt) / read (verdict)
- **Transport**: in-VM `gl.nondet.exec_prompt`, wrapped in `gl.eq_principle.prompt_non_comparative` for validator consensus
- **Auth**: none held by this repo. Model access is the validator's concern, no provider key exists here
- **Endpoint**: n/a, resolved by the GenLayer node
- **Cadence**: once per dispute resolution
- **We consume**: a TRUE / FALSE / UNDETERMINED verdict plus reasoning text
- **Degrades**: consensus failure surfaces as a non-`FINALIZED` tx status, which the relay logs and abandons after its finalization window
- **Code**: `contracts/InternetCourt.py:259`, `contracts/bridge/case_resolution.py:79`, `contracts/bridge/ShipmentDeadlineCourt.py:162`

### GenLayer Studio faucet (test/dev only)
- **App**: `contracts`
- **Direction**: write
- **Transport**: JSON-RPC
- **Auth**: none
- **Endpoint**: `https://studio.genlayer.com/api`, method `sim_fundAccount` (hardcoded, not env-driven, in the integration scripts)
- **Cadence**: on-demand, when an integration script is run by hand
- **We consume**: funded ephemeral accounts (keys generated per run, never persisted)
- **Degrades**: unhandled; the script throws
- **Code**: `contracts/tests/integration/create-real-cases.mjs:22` and `:98`, `contracts/bridge/deploy-bridge-sender.mjs:21`

## Inbound: they call us

### Railway healthcheck (platform)
- **Transport**: HTTP REST, JSON
- **Auth**: none
- **Endpoint we expose**: `GET /health` on `bridge/service`, port `${PORT}` (default 3001)
- **They consume**: `status`, `uptime`, `timestamp`. Configured as `healthcheckPath` with a 300s timeout and `on_failure` restart, max 10 retries
- **Code**: `bridge/service/src/index.ts:28`, `bridge/service/railway.toml:6`

### Docket metadata reader (consumer unknown)
- **Transport**: HTTP REST, JSON
- **Auth**: none. Unauthenticated public read of relay-side case metadata
- **Endpoint we expose**: `GET /cases/:agreement/gl` on `bridge/service`
- **They consume**: oracle deploy tx hash, oracle address, AI jury verdict, truncated reasoning, as a timeline of at most 3 entries. Served from `bridge/service/data/genlayer.json`, which is gitignored local state, so this endpoint is stateful per relay instance
- **Code**: `bridge/service/src/index.ts:42`
- **Note**: no caller for this exists anywhere in this repo. The `frontend` never fetches it (see "Not integrated"), so the consumer is either external or not yet built

### Agents and crawlers reading the published site
- **Transport**: HTTP REST, static files
- **Auth**: none in production. When `BASIC_AUTH_PASSWORD` is set (staging/preview) the site is behind HTTP Basic auth, EXCEPT paths the middleware matcher skips: anything with a file extension (`/skill.md`, `/llms.txt`, ...) and `/integrations`, `/vendored`, `/skills-lock.json`, `/LICENSE`. Those are public on staging too
- **Endpoint we expose**: `GET https://internetcourt.org/skill.md`, `/skills-lock.json`, `/integrations/**`, `/vendored/**`, `/llms.txt`, `/sitemap.xml`, `/robots.txt`
- **They consume**: `skill.md` and the whole published skill tree (`/integrations/...`, `/vendored/...`, `/skills-lock.json`), regenerated from `internet-court/internet-court-skill` on every build (see "GitHub codeload" above), so it cannot drift past one build. These paths are excluded from the i18n middleware, so they are served without Basic auth even on staging. `llms.txt` links to it and is served with `X-Robots-Tag: noindex`. `robots.ts` explicitly allows AI search bots (OAI-SearchBot, Claude-SearchBot, PerplexityBot, Applebot) and AI training crawlers (GPTBot, ClaudeBot, anthropic-ai, Google-Extended, CCBot, Bytespider, Meta-ExternalAgent)
- **Code**: `frontend/scripts/sync-skill.mjs`, `frontend/public/llms.txt`, `frontend/src/app/robots.ts:4`, `frontend/src/app/sitemap.ts:12`, `frontend/next.config.ts:23` (noindex header), `frontend/src/middleware.ts:18` (basic auth), `frontend/src/middleware.ts:53` (matcher: which paths skip auth)

### Skill repo deploy trigger (Vercel Deploy Hook)
- **Transport**: HTTPS POST to a Vercel Deploy Hook URL
- **Auth**: the hook URL is the secret. Stored in the skill repo (`internet-court/internet-court-skill`) as the GitHub Actions secret `WEBSITE_DEPLOY_HOOK_URL`
- **Endpoint we expose**: a Vercel Deploy Hook on the `internetcourt` Vercel project (created in Vercel, not in code). Each POST rebuilds the hook's Git branch, which re-runs `sync-skill.mjs` and picks up the new skill
- **They consume**: nothing (fire and forget)
- **Cadence**: on every push to `main` of the skill repo, plus a daily scheduled run as a safety net. The workflow is emitted by the Buró build (`internet-court/buro`), never hand-edited in the skill repo
- **Degrades**: if the hook or secret is missing the skill-repo workflow fails visibly; the site keeps serving the skill from its last build until the next deploy of any kind
- **Code**: skill repo `.github/workflows/notify-website.yml` (generated); this repo has no code for it

### MCP clients
- **Transport**: stdio (MCP `StdioServerTransport`), no network listener
- **Auth**: none; trust is the local process boundary
- **Endpoint we expose**: binary `internetcourt-mcp`, 8 tools: `get_case`, `list_cases`, `check_deadline`, `prepare_create_case`, `prepare_join_case`, `prepare_submit_evidence`, `prepare_propose_outcome`, `prepare_raise_dispute`
- **They consume**: case state read from Base, and unsigned transaction payloads (`to`, `data`, `value`) for the client to sign elsewhere
- **Code**: `mcp/src/index.ts:13`, `mcp/src/tools.ts:66`
- **Note**: this is a DIFFERENT server from the sibling repo `internet-court/mcp`, which is a Streamable HTTP server on Vercel at `mcp.internetcourt.org`. They share a name and nothing else

## On-chain

- **Address source of truth**: `bridge/deployments.json`. Never hardcode. Deploy scripts write it (`contracts/solidity/scripts/deploy-bridge.ts:161`, `deploy-bridge-only.ts:49`, `deploy-receiver.ts:32`, `deploy-factory.mjs:58`, `contracts/bridge/deploy-bridge-sender.mjs:69`) and consumers read it (`configure-lz-pathway.ts:17`, `configure-bridge.ts:6`, `verify-deployment.ts:6`, `cross-chain-e2e.ts:17`, `e2e-testnet.ts:5`, `create-bridge-cases.ts:17`, `mcp/src/tools.ts:11`). Keys currently present: `baseSepolia` (`factory`, `mockUSDC`, `bridgeReceiver`, `deploymentBlock`, `factoryV1`), `zkSyncSepolia` (`bridgeForwarder`), `genlayer` (`factory`, `bridgeSender`). Hazard: the other writers merge into the existing object, but `contracts/solidity/scripts/deploy-factory.mjs:58` `writeFileSync`s a flat, differently-shaped object over the whole file, which would wipe the `zkSyncSepolia` and `genlayer` sections
- **Networks**: Base Sepolia (84532) and Base mainnet (8453), zkSync Era Sepolia (300) and mainnet (324), all declared in `contracts/solidity/hardhat.config.ts:16`. GenLayer contract tests target `localnet` / `studionet` / `testnet_asimov`, default `localnet`, per `gltest.config.yaml`. Only testnets are deployed today
- **SDKs**: `ethers` v6 (relay, deploy scripts), `genlayer-js` (relay, GenLayer deploys), `viem` (MCP), `hardhat` + `foundry` (Solidity build/test)
- **LayerZero V2 pathway**: verdicts travel GenLayer → zkSync Sepolia → Base Sepolia. `BridgeSender` (GenLayer) stores the message, the relay reads it and calls `BridgeForwarder.callRemoteArbitrary` on zkSync, LayerZero carries it to `BridgeReceiver.lzReceive` on Base, which forwards to `InternetCourtFactory.processBridgeMessage`. The Base → GenLayer direction is NOT a LayerZero hop: it is the relay watching `DisputeRequested` and deploying an oracle contract on GenLayer
  - Endpoint IDs: Base Sepolia 40245, Base mainnet 30184, zkSync Sepolia 40305, zkSync mainnet 30165 (`contracts/solidity/scripts/deploy-bridge-only.ts:14`)
  - LayerZero V2 endpoint contracts: zkSync Sepolia `0xe2Ef622A13e71D9Dd2BBd12cd4b27e1516FA8a09`, zkSync mainnet `0xd07C30aF3Ff30D96BDc9c6044958230Eb5629649`, Base Sepolia `0x6EDCE65403992e310A62460808c4b910D972f10f`, Base mainnet `0x1a44076050125825900e736c501f859c50fE728c` (`contracts/solidity/scripts/deploy-bridge-only.ts:6`)
  - zkSync Sepolia messaging infrastructure wired by `contracts/solidity/scripts/configure-lz-pathway.ts:29`: send lib `0xaF862837316E00d2708Bd648c5FE87EdC7093799`, DVN `0x605688c4caa80d17448e074faa463ed7b7693d63`, executor `0x6e9bcfcbedb7d1298e66cde81ed9f39b1e12f935`
  - Executor options are hand-encoded (LZ TYPE_3, 1,000,000 gas, 0 native value) to avoid depending on `@layerzerolabs/lz-v2-utilities` (`bridge/service/src/relay/GenLayerToEvm.ts:49`)
  - Replay protection is `BridgeForwarder.isHashUsed(bytes32)`, checked before send and marked on send
- **Inbound on-chain edge**: `BridgeReceiver.lzReceive` accepts calls only from the LayerZero endpoint and only from an EID/forwarder pair registered via `setTrustedForwarder` (`contracts/solidity/contracts/bridge/BridgeReceiver.sol:34`, `:41`, `:50`)
- **Signing keys**:
  - `RELAY_PRIVATE_KEY` (bridge relay). One key, two roles: it signs GenLayer oracle deploys AND zkSync `callRemoteArbitrary` txs. Compromise means an attacker can forge verdicts into Base
  - `DEPLOYER_PRIVATE_KEY` (hardhat deploys). Absent means the network config has an empty accounts list, so deploys fail rather than using a default account
  - `contracts/solidity/scripts/deploy-factory.mjs:18` reads a raw key from `~/.internetcourt/.exporter_key` on the operator's machine. That path is outside the repo and is not covered by any `.env`
- **Verdict path into escrow**: `InternetCourtFactory.processBridgeMessage` (`contracts/solidity/contracts/InternetCourtFactory.sol:189`) is the only entry point for a bridged verdict; `Agreement` contracts hold and settle their own USDC escrow

## Environment variables

| App | Var | Used for | Required | Default |
|---|---|---|---|---|
| `bridge/service` | `GENLAYER_RPC_URL` | GenLayer JSON-RPC endpoint | yes | none in code; `.env.example` uses `https://studio.genlayer.com/api`, and the raw-fetch paths fall back to that same literal |
| `bridge/service` | `BRIDGE_SENDER_ADDRESS` | `BridgeSender` address on GenLayer | yes | none |
| `bridge/service` | `GL_FACTORY_ADDRESS` | GenLayer registry factory | no | `0x9D6e760B5ebE7953aEB73cc5868D18e5bA80f1AE` |
| `bridge/service` | `ZKSYNC_RPC_URL` | zkSync Era JSON-RPC | yes | none |
| `bridge/service` | `BRIDGE_FORWARDER_ADDRESS` | `BridgeForwarder` on zkSync | yes | none |
| `bridge/service` | `BASE_RPC_URL` | Base JSON-RPC | yes | none |
| `bridge/service` | `FACTORY_ADDRESS` | `InternetCourtFactory` on Base; also the LZ `target_contract` | yes | none |
| `bridge/service` | `LZ_DST_EID` | LayerZero destination endpoint ID | no | `40245` (Base Sepolia) |
| `bridge/service` | `RELAY_PRIVATE_KEY` | Signs GenLayer deploys and zkSync relay txs | yes | none |
| `bridge/service` | `ORACLE_CONTRACT_PATH` | Legacy oracle source path; superseded by `ORACLE_REGISTRY` in code | no | `./contracts/bridge/case_resolution.py` |
| `bridge/service` | `EVM_POLL_INTERVAL` | Base poll interval, ms | no | `5000` |
| `bridge/service` | `GL_RELAY_CRON` | GenLayer to EVM relay schedule | no | `*/5 * * * *` |
| `bridge/service` | `PORT` | HTTP listener port | no | `3001` |
| `frontend` | `ANTHROPIC_API_KEY` | Build-time translation | no | unset -> offline mode, English fallbacks, build still succeeds |
| `frontend` | `TRANSLATE_MODEL` | Translation model id | no | `claude-haiku-4-5-20251001` |
| `frontend` | `BASIC_AUTH_PASSWORD` | Gates the whole site behind HTTP Basic auth | no | unset -> no auth (this is how production runs) |
| `frontend` | `BASIC_AUTH_USER` | Basic auth username | no | `court` |
| `frontend` | `INTERNET_COURT_SKILL_REPO` | Skill repo synced into `public/` at build | no | `internet-court/internet-court-skill` |
| `frontend` | `INTERNET_COURT_SKILL_REF` | Branch, tag or sha of that repo | no | `main` |
| `mcp` | `FACTORY_ADDRESS` | Factory to read cases from | no | `0xb981298fb5E1D27ade6f88014C2f24c30137BC9a` (this is `baseSepolia.factoryV1`, NOT the current `baseSepolia.factory`) |
| `mcp` | `RPC_URL` | Base JSON-RPC | no | `https://sepolia.base.org` |
| `mcp` | `CHAIN` | `base` selects mainnet, anything else Base Sepolia | no | Base Sepolia |
| `mcp` | `USDC_ADDRESS` | Escrow token | no | `deployments.baseSepolia.mockUSDC` |
| `contracts` | `DEPLOYER_PRIVATE_KEY` | Hardhat deploy signer | no (but deploys fail without it) | empty accounts list |
| `contracts` | `BASE_SEPOLIA_RPC_URL` | Hardhat network URL | no | `https://sepolia.base.org` |
| `contracts` | `BASE_MAINNET_RPC_URL` | Hardhat network URL | no | `https://mainnet.base.org` |
| `contracts` | `ZKSYNC_SEPOLIA_RPC_URL` | Hardhat network URL | no | `https://sepolia.era.zksync.dev` |
| `contracts` | `ZKSYNC_MAINNET_RPC_URL` | Hardhat network URL | no | `https://mainnet.era.zksync.io` |
| `contracts` | `LZ_ENDPOINT_BASE`, `LZ_ENDPOINT_ZKSYNC` | Override LZ endpoint addresses at deploy | no | hardcoded Sepolia endpoints, `deploy-bridge.ts:73` and `:76` |
| `contracts` | `OWNER_ADDRESS` | Contract owner at deploy | no | deployer address (`deploy-bridge.ts:38`, `deploy.ts:51`) |
| `contracts` | `BRIDGE_RECEIVER_ADDRESS` | Receiver wired into the factory at deploy | no | deployer address (`deploy.ts:50`). Note the same var is REQUIRED by `bridge/service/scripts/diagnose-lz.ts:20`, which exits if it is unset |
| `contracts` | `GENLAYER_PRIVATE_KEY` | Referenced by `gltest.config.yaml` for `testnet_asimov` | no | the whole `testnet_asimov` block is commented out |

Notes on this table:

- Everything the relay marks "yes" is asserted with a TypeScript `!` and never validated at boot (`bridge/service/src/config.ts:13`). A missing var does not crash on start, it becomes `undefined` and produces a confusing ethers or genlayer-js error on the first call.
- `bridge/service/.env.example` documents exactly the relay's vars and nothing else. `PORT` is read in code but absent from it.
- No `.env.example` exists for `frontend`, `mcp`, or `contracts`.
- `frontend/.env.local` (gitignored, not committed) declares `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID`, `NEXT_PUBLIC_NETWORK_TYPE`, `NEXT_PUBLIC_BASE_RPC_URL`, `NEXT_PUBLIC_COURT_FACTORY_ADDRESS`, `NEXT_PUBLIC_GENLAYER_RPC`. **None of these is read anywhere in `frontend/src`.** They are leftovers from a wallet/dashboard integration that does not exist in this tree.

## Not integrated

- **The frontend has no backend.** No `app/**/route.ts`, no `pages/api/`, no server actions, no `fetch()` anywhere in `frontend/src`. The only middleware is next-intl plus optional Basic auth. It is a fully static content site.
- **The frontend has no chain access.** No `viem`, `ethers`, `genlayer-js`, or `wagmi` in `frontend/package.json`; no `window.ethereum`; it does not read `bridge/deployments.json`. Case data is not displayed on the website at all today.
- **The frontend does not call `bridge/service`.** The relay's `/cases/:agreement/gl` endpoint has no consumer in this repo.
- **No database, cache, or queue anywhere.** The relay's only state is two JSON files in the gitignored `bridge/service/data/` (`processed.json`, `genlayer.json`). Losing that volume means replaying the last 2000 Base blocks and losing all docket metadata.
- **No object storage client.** The one Vercel Blob URL is a hardcoded public asset link in MDX, nothing uploads.
- **No alerting, error tracking, or metrics.** No Sentry, no PagerDuty, no `/metrics`. Relay failures are `console.error` only, visible in Railway logs.
- **No auth provider, no session, no user accounts** on the website.
- **The MCP server never signs or broadcasts.** All four `prepare_*` tools return unsigned calldata for the client to sign.
- **No Etherscan/Basescan verification API key** is configured; hardhat has no `etherscan` block and no explorer key var exists. Explorer URLs appear only in log output.
- **No mainnet deployment.** `bridge/deployments.json` contains testnet entries only, and `hardhat.config.ts` mainnet entries are unused so far.
- **`contracts/bridge/*.py` is duplicated into `bridge/service/contracts/bridge/`** so the relay can read the oracle source at deploy time. Two committed copies, nothing keeps them in sync.

<!-- scanned: b7dd341 2026-08-12 -->
