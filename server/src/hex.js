// 0x-prefixed hex bytes, checked in linear time. A regex that repeats a group over the input (/^0x([0-9a-f]{2})*$/)
// keeps one backtracking frame per byte: from a few megabytes on (less inside a deep call stack or in a browser) it
// overflows the regex stack and throws a RangeError instead of answering false. A plain character class plus a length
// check gives the same answer for every input, in bounded time.

/**
 * The most hex characters a calldata-like field may hold (1 MiB, about 512 KiB of bytes). The Firewall and the HTTP
 * server already refuse a request body above 1 MB, so no request they accept carries more; MCP over stdio and the
 * framework adapters have no body cap, so the field caps itself. Ethereum nodes refuse transactions above 128 KiB.
 */
export const MAX_HEX_DATA = 1024 * 1024;

const HEX_CHARS = /^0x[0-9a-fA-F]*$/;

/**
 * Whether `s` is a string of 0x followed by whole bytes (either case): at least `min` bytes and at most `max`
 * characters in all, 0x included. The length checks run before the regex.
 */
export const isHexBytes = (s, { min = 0, max = Infinity } = {}) => typeof s === 'string' && s.length % 2 === 0 && s.length >= 2 + 2 * min && s.length <= max && HEX_CHARS.test(s);
