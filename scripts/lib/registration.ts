import { ethers } from "ethers";
import { ask } from "./chain";
import { getIntegratorConfig } from "./diamond";

/**
 * Did p2p.me register `integrator` the way `registrationCalls` below asks for it? Returns one
 * sentence per wrong value, so an empty list is good. null: it is not registered at all.
 */
export async function registrationProblems(
  provider: ethers.Provider,
  diamond: string,
  integrator: string
): Promise<string[] | null> {
  const config = await getIntegratorConfig(provider, diamond, integrator);
  if (!config.isActive && config.proxyImpl === ethers.ZeroAddress) return null;
  const abi = ["function proxyImpl() view returns (address)"];
  const own: string = await new ethers.Contract(integrator, abi, provider).proxyImpl();

  const problems: string[] = [];
  if (!config.isActive) problems.push("isActive is false: p2p.me refuses every new sale");
  if (config.usdcThroughIntegrator)
    problems.push(
      "usdcThroughIntegrator is true, not false: sales complete without being credited to the shop"
    );
  if (!config.cancelCallbackEnabled)
    problems.push(
      "cancelCallbackEnabled is false, not true: cancelled orders keep their place in the daily limit and their use of a link"
    );
  if (config.proxyImpl !== own)
    problems.push(
      `proxyImpl is ${config.proxyImpl}, the contract's own is ${own}: p2p.me refuses every new sale, and can set this only once`
    );
  return problems;
}

const COSIGN = new ethers.Interface([
  "function proposeCoSigned(bytes4 selector, bytes32 paramsHash, uint8)",
  "function facetAddress(bytes4 selector) view returns (address)",
]);

/**
 * Where the Diamond wants two of p2p.me's Safes, the Marketing Safe first proposes a call
 * and then the Dev Safe sends it. This is the proposal for `data`, the call the Dev Safe
 * will send. null: the Diamond has no proposals (or cannot be asked).
 */
export async function proposalFor(
  provider: ethers.Provider,
  diamond: string,
  data: string
): Promise<{ words: string; data: string } | null> {
  const c = new ethers.Contract(diamond, COSIGN, provider);
  const facet = await ask(() => c.facetAddress(COSIGN.getFunction("proposeCoSigned")!.selector));
  if (facet === undefined || facet === ethers.ZeroAddress) return null;
  const selector = data.slice(0, 10);
  const paramsHash = ethers.keccak256(`0x${data.slice(10)}`);
  return {
    words: `proposeCoSigned(${selector}, ${paramsHash}, 2)`,
    data: COSIGN.encodeFunctionData("proposeCoSigned", [selector, paramsHash, 2]),
  };
}

const REGISTRY = new ethers.Interface([
  "function registerIntegrator(address integrator, bool usdcThroughIntegrator, address proxyImpl, bool cancelCallbackEnabled)",
  "function setIntegratorCancelCallback(address integrator, bool enabled)",
  "function facetAddress(bytes4 selector) view returns (address)",
]);
/** The form before the cancel callback was part of it. Base Sepolia may still have it. */
const OLD_REGISTRY = new ethers.Interface([
  "function registerIntegrator(address integrator, bool usdcThroughIntegrator, address proxyImpl)",
]);

/**
 * What p2p.me has to send to the Diamond to register an integrator that wants the
 * cancel callback. One call with four arguments; two calls on a Diamond that only
 * knows the older form. A Diamond that cannot be asked gets the four arguments.
 *
 * Without the cancel callback a cancelled order keeps its place in the merchant's
 * daily limit and its use of the payment link, and nothing ever reports it.
 */
export async function registrationCalls(
  provider: ethers.Provider,
  diamond: string,
  integrator: string,
  proxyImpl: string
): Promise<{ words: string; data: string }[]> {
  const through = false; // the Diamond pays the merchant's proxy, onOrderComplete pulls it in
  const c = new ethers.Contract(diamond, REGISTRY, provider);
  const routed = async (iface: ethers.Interface) => {
    const selector = iface.getFunction("registerIntegrator")!.selector;
    const facet = await ask(() => c.facetAddress(selector));
    return facet === undefined ? undefined : facet !== ethers.ZeroAddress;
  };
  if ((await routed(REGISTRY)) === false && (await routed(OLD_REGISTRY))) {
    return [
      {
        words: `registerIntegrator(${integrator}, ${through}, ${proxyImpl})`,
        data: OLD_REGISTRY.encodeFunctionData("registerIntegrator", [
          integrator,
          through,
          proxyImpl,
        ]),
      },
      {
        words: `setIntegratorCancelCallback(${integrator}, true)`,
        data: REGISTRY.encodeFunctionData("setIntegratorCancelCallback", [integrator, true]),
      },
    ];
  }
  return [
    {
      words: `registerIntegrator(${integrator}, ${through}, ${proxyImpl}, true)`,
      data: REGISTRY.encodeFunctionData("registerIntegrator", [
        integrator,
        through,
        proxyImpl,
        true,
      ]),
    },
  ];
}
