# Whitelisting

**PR merge ≠ whitelisting.** This document describes how a merged integrator becomes a live integrator on the P2P Diamond.

## Why two steps

Merging code into `main` says: "this contract is reviewed, tested, and conforms to the protocol." Whitelisting on the Diamond says: "this exact deployed bytecode is allowed to call `placeB2BOrder`." Keeping them separate means:

- A code review never directly grants on-chain power.
- Multiple deployments of the same code can be whitelisted independently (e.g. one on Sepolia for testing, one on mainnet for production).
- A compromise of the repo doesn't auto-grant a malicious integrator access to the Diamond.

## The flow

### 1. Deploy

After your PR is merged:

```bash
cd payment-integrators
git pull
npm install
DIAMOND_ADDRESS=0x... USDC_ADDRESS=0x... \
  npx hardhat run scripts/deploy-<your-name>.ts --network base
```

Log the deployed integrator address and any side artifacts (proxy implementation, etc.). The deployer key becomes the integrator's owner.

### 2. Verify on Etherscan / Sourcify

```bash
npx hardhat verify --network base <integrator-address> <constructor args>
```

The source on Etherscan must match the merged commit. Reviewers will diff the verified source against the commit hash.

### 3. Send your whitelist request

Fill in the form in [`WHITELIST-REQUEST-TEMPLATE.md`](WHITELIST-REQUEST-TEMPLATE.md) and email it to info@p2pkit.com, or post it in your Telegram group if you have one. These lines need some explaining:

- **Merged commit**: short SHA, e.g. `8f89206`
- **Pinned `proxyImpl`**: `0x...` — output of `cast call <integrator> "proxyImpl()(address)" --rpc-url <rpc>`
- **Runtime bytecode hash**: `keccak256(<runtime bytecode>)` — paste output of `cast code <addr> | cast keccak`
- **Expected `circleId`(s)**: integer(s) the integrator will pass to `placeB2BOrder`
- **`usdcThroughIntegrator`**: `true` or `false` — pinned at registration. `true` routes BUY proceeds to the integrator on completion (e.g. `ExampleIntegrator`); `false` routes direct to the order's `recipientAddr` (e.g. LotPot, where that's the user's proxy). Must match what the integrator's `onOrderComplete` was coded to expect.
- **`cancelCallbackEnabled`**: `true` or `false` — whether the Diamond calls your `onOrderCancel` when a BUY order is cancelled. Say `true` if your contract gives something back there, such as a daily count, an in-flight slot or a single-use link: with `false` the Diamond never calls it, and a cancelled or expired order keeps what it took. With `true`, `onOrderComplete` must still accept an order that was cancelled before, because a won dispute completes it later, and `onOrderCancel` must cope with being called more than once.
- **Operational contact**: how to reach you for incident response

### 4. P2P team verifies + whitelists

Reviewers:

1. Pull the merged commit, compile, compare bytecode hash against the deployed contract.
2. Confirm verified source on Etherscan matches the merged commit.
3. Confirm the integrator's pinned `proxyImpl` matches the canonical `UserProxy` bytecode. This is an **off-chain review check** — the Diamond does not re-verify proxy bytecode on `registerIntegrator`; it only stores the address. If a non-canonical `proxyImpl` is registered, the CREATE2 auth path still works (clones of the non-canonical impl will pass `msg.sender` derivation) but the proxy's USDC-trapping behavior would be whatever the non-canonical impl implements. The off-chain bytecode-match is therefore the actual security gate.
4. Confirm constructor parameters (Diamond address, USDC address, per-tx and daily limits, etc.) are correct.
5. Submit `registerIntegrator(integrator, usdcThroughIntegrator, proxyImpl, cancelCallbackEnabled)` on the Diamond (gated by `onlySuperAdmin`). The older Base Sepolia Diamond (`0xeb0BB8E3c014D915D9B2df03aBB130a1Fb44beb9`) takes only the first three, and turns the callback on with `setIntegratorCancelCallback(integrator, true)`.

**`proxyImpl` is set-once per integrator.** Re-registering the same integrator address with a different `proxyImpl` reverts with `B2BProxyImplLocked` — this is the on-chain enforcement that prevents a registered integrator from later rotating its proxy implementation under existing clones. The other fields (`isActive`, `usdcThroughIntegrator`, `cancelCallbackEnabled`) can be re-asserted by calling `registerIntegrator` again with the same `proxyImpl`. To take an integrator offline, use `deactivateIntegrator(integrator)`; in-flight orders continue to complete, only new placements fail.

### 5. Smoke-test on Sepolia first

For mainnet whitelisting, P2P will typically require:

- A working Sepolia deployment whitelisted on the Sepolia Diamond.
- At least one successful end-to-end order on Sepolia, including `onOrderComplete` callback execution.

If you're targeting mainnet directly without a Sepolia pre-flight, expect reviewers to push back.

## Removal / replacement

Integrators are immutable. To "upgrade" an integrator:

1. Open a PR with the new version (different filename or new subdirectory if substantive changes).
2. After merge, deploy the new contract.
3. Send a whitelist request for the new address, the same way.
4. Optionally, send a separate "deregister request" for the old address — P2P will deregister once you've migrated traffic.

Do not attempt to use a proxy pattern to make the integrator upgradeable. The Diamond's CREATE2 auth would still work, but you'd be giving yourself a privileged surface that the security model doesn't account for. Immutability is a deliberate constraint of this repo.

## Emergency deregistration

If a security issue is discovered in a live integrator, P2P maintainers can deregister it from the Diamond unilaterally. This is a one-way action — re-registration requires a fresh whitelist request. We will notify the integrator owner before deregistering whenever possible, but a critical bug may trigger immediate action.
