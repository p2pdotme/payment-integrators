# Whitelist request

Copy this form, fill it in, and send it to info@p2pkit.com, or post it in your Telegram group if you have one. Fill in every line that doesn't say "optional". [WHITELISTING.md](WHITELISTING.md#3-send-your-whitelist-request) explains the less obvious ones.

Subject: `[Whitelist] <Integrator name> on <network>`

```markdown
## Integrator

- **Name**:
- **Source path**: contracts/integrators/...
- **Merged commit**:

## Deployment

- **Network**: base or baseSepolia
- **Integrator address**: 0x...
- **Deployer address**: 0x...
- **Constructor args used**:
- **Block and transaction hash of the deployment** (optional):

## Verification

- **Etherscan / Basescan link** (with the verified source):
- **Sourcify link** (optional):
- **Runtime bytecode hash**: 0x...
- **Pinned proxyImpl**: 0x...

## Operational params

- **Expected circleId(s)**:
- **usdcThroughIntegrator**: true or false
- **cancelCallbackEnabled**: true or false
- **Owner address** (of the integrator): 0x...
- **Operational contact** (for incident response):

## Pre-flight

- [ ] Bytecode hash matches the merged commit
- [ ] Etherscan source verified
- [ ] (mainnet only) Sepolia version has been live with successful E2E orders
- [ ] Any upstream allowlists (e.g. Megapot batch facilitator) have been set up

## Notes
```
