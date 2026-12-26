import { utils } from "ethers";

/** The signed fields that make up a Polymarket order. */
export interface OrderFields {
  salt: string;
  maker: string;
  signer: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  side: string;
  signatureType: number;
  timestamp: string;
  metadata: string;
  builder: string;
}

const ORDER_TYPES = {
  Order: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "makerAmount", type: "uint256" },
    { name: "takerAmount", type: "uint256" },
    { name: "side", type: "uint8" },
    { name: "signatureType", type: "uint8" },
    { name: "timestamp", type: "uint256" },
    { name: "metadata", type: "bytes32" },
    { name: "builder", type: "bytes32" },
  ],
};

/**
 * Polymarket names an order by its signing hash. Working it out ourselves
 * means we can save the id before the order is sent.
 */
export function compute_order_id(order: OrderFields, chain_id: number, exchange: string): string {
  const domain = {
    name: "Polymarket CTF Exchange",
    version: "2",
    chainId: chain_id,
    verifyingContract: exchange,
  };
  const { salt, maker, signer, tokenId, makerAmount, takerAmount } = order;
  const { signatureType, timestamp, metadata, builder } = order;
  return utils._TypedDataEncoder.hash(domain, ORDER_TYPES, {
    ...{ salt, maker, signer, tokenId, makerAmount, takerAmount },
    ...{ signatureType, timestamp, metadata, builder },
    side: order.side === "BUY" ? 0 : 1,
  });
}
