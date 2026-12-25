// The demo machine's pairing, behind one small adapter: the only file that calls leeway-mcp's
// src/ownerconsole/link.js pairing functions. The rest of the demo (instance.mjs, the supervisor, the Mini App) sees
// one flow description and three steps, so a new pairing version changes this file and the flow it reports.
//
// The flow, as the supervisor's status and the Mini App read it:
//   phoneCode    the phone shows a code that the owner types into the machine's terminal. In the demo the "terminal" is
//                the demo page itself (POST /v1/code)
//   machineCode  the machine shows a code that the owner types into the phone before the machine releases anything
//                that would allow PIN guessing (Owner Console v3, two-way pairing). The demo page shows it as the demo
//                terminal's output; the phone's own pairing screen asks for it. null in v2
//
// v2 (next/1.10-owner-console-v2, PAIR_V 2): commit -> signed nonce -> reveal, then the phone's code is typed into the
//   terminal; `console pair --approve full --max-usd N`.
// v3 (next/1.10-owner-console-v3, not landed yet): add an adapter below once its interface is known; the expected shape
//   is the same three steps, with awaitPhone() also returning the machine's confirmation code (flow.machineCode).

/**
 * @param {{link: object, store: object, wire: object}} mods  leeway-mcp's ownerconsole/link.js, store.js and wire.js
 * @returns {{version: number, flow: {phoneCode: boolean, machineCode: boolean},
 *   open(): Promise<{pairing: string, exp: number, machine: object, mbox: string, tok: string}>,
 *   awaitPhone(o: {waitS?: number, onCommit?: Function}): Promise<{hello: object, device: object, machineCode: string|null}>,
 *   confirm(hello: object, o: {code: string, signer: object, maxUsd: number}): Promise<void>}}
 */
export function createPairing({ link, store, wire }) {
  const v = Number(wire?.PAIR_V);
  const make = ADAPTERS[v];
  if (!make) throw new Error(`this leeway-mcp tree speaks Owner Console pairing v${Number.isFinite(v) ? v : '?'}; the demo knows v${Object.keys(ADAPTERS).join(', v')}`);
  return make({ link, store });
}

const ADAPTERS = {
  2: ({ link, store }) => ({
    version: 2,
    flow: { phoneCode: true, machineCode: false },
    async open() {
      const o = await link.openPairing({ label: null, appLink: null });
      const pend = store.readPending();
      return { pairing: o.pairing, exp: pend.exp ?? o.exp, machine: o.machine, mbox: pend.mbox, tok: pend.tok };
    },
    async awaitPhone({ waitS = 20, onCommit } = {}) {
      const hello = await link.awaitHello({ waitS, onCommit });
      return { hello, device: { id: String(hello.dev ?? '').slice(0, 8), label: hello.phoneLabel, fingerprint: hello.fingerprint }, machineCode: null };
    },
    async confirm(hello, { code, signer, maxUsd }) {
      await link.completePairing(hello, { code, signer, approve: { mode: 'full', maxUsd } });
    },
  }),
};

export const PAIRING_VERSIONS = Object.keys(ADAPTERS).map(Number);
/** The pairing strings the known versions hand over (v2: lc2_ + 196 base64url characters, no secret in it). */
export const PAIRING_STRING_RE = /^lc2_[A-Za-z0-9_-]{196}$/;
/** A machine-shown confirmation code (v3), as the status passes it on: short, letters and digits only. */
export const MACHINE_CODE_RE = /^[A-Za-z0-9-]{4,16}$/;
