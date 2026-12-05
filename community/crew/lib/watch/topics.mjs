// Event topics for Wallet Watch. Every topic0 is computed here with viem's keccak-256 of the canonical event
// signature (toEventSelector), never typed in by hand; test/watch.test.mjs re-checks the values against the literals
// documented in WATCH.md and used by server/src/onchain.js.
import { toEventSelector } from 'viem';

export const EVENTS = Object.freeze({
  // ERC-20 Transfer(address indexed from, address indexed to, uint256 value): 3 topics + 32 bytes of data.
  // ERC-721 Transfer has the same signature with tokenId indexed: 4 topics, no data.
  TRANSFER: 'Transfer(address,address,uint256)',
  // ERC-20 Approval(address indexed owner, address indexed spender, uint256 value): 3 topics + 32 bytes.
  // ERC-721 Approval(owner, approved, tokenId indexed): 4 topics, no data.
  APPROVAL: 'Approval(address,address,uint256)',
  // ERC-721 / ERC-1155 ApprovalForAll(address indexed owner, address indexed operator, bool approved).
  APPROVAL_FOR_ALL: 'ApprovalForAll(address,address,bool)',
  // Permit2 (IAllowanceTransfer) Approval(address indexed owner, address indexed token, address indexed spender,
  // uint160 amount, uint48 expiration): emitted by Permit2.approve().
  PERMIT2_APPROVAL: 'Approval(address,address,address,uint160,uint48)',
  // Permit2 Permit(address indexed owner, address indexed token, address indexed spender, uint160 amount,
  // uint48 expiration, uint48 nonce): emitted when a signed Permit2 allowance is submitted on-chain.
  PERMIT2_PERMIT: 'Permit(address,address,address,uint160,uint48,uint48)',
});

export const TOPIC = Object.freeze(Object.fromEntries(Object.entries(EVENTS).map(([k, sig]) => [k, toEventSelector(sig)])));

// Permit2: same address on every chain (CREATE2). Its bytecode (9,152 bytes) was read on Base and Robinhood Chain on
// 2026-12-04, and both chains returned Approval and Permit logs from it for the topics above.
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';

// Filter 1 (topic1 = a watched address): outgoing transfers and every approval the wallet granted.
// In all five events topic1 is the sender / owner, so one OR list covers them.
export const OWNER_TOPICS0 = Object.freeze([TOPIC.TRANSFER, TOPIC.APPROVAL, TOPIC.APPROVAL_FOR_ALL, TOPIC.PERMIT2_APPROVAL, TOPIC.PERMIT2_PERMIT]);
// Filter 2 (topic2 = a watched address): incoming transfers (ERC-20 and ERC-721).
export const INCOMING_TOPICS0 = Object.freeze([TOPIC.TRANSFER]);
