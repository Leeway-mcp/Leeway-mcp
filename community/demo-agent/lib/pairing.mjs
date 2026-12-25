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
// v3 (next/1.10-owner-console-v3, PAIR_PV 3; the lc2_ string is unchanged, PAIR_V stays 2): two-way codes. After the
//   phone's code matched (link.confirmCode), the machine shows its own code (code2); the owner types it into the phone,
//   which proves it in a pair-confirm (with its PIN key, chosen only then); link.awaitConfirm waits for that, then
//   link.completePairing enrolls. The machine code exists only after the phone's code was checked, so confirm() hands it
//   over through `onMachineCode` (awaitPhone() still returns machineCode null).

/**
 * @param {{link: object, store: object, wire: object}} mods  leeway-mcp's ownerconsole/link.js, store.js and wire.js
 * @returns {{version: number, flow: {phoneCode: boolean, machineCode: boolean},
 *   open(): Promise<{pairing: string, exp: number, machine: object, mbox: string, tok: string}>,
 *   awaitPhone(o: {waitS?: number, onCommit?: Function}): Promise<{hello: object, device: object, machineCode: string|null}>,
 *   confirm(hello: object, o: {code: string, signer: object, maxUsd: number, onMachineCode?: Function, waitS?: number}): Promise<void>}}
 */
export function createPairing({ link, store, wire }) {
  // the pairing exchange version: PAIR_PV from v3 on (the string layout PAIR_V stayed 2), else PAIR_V
  const v = Number(wire?.PAIR_PV ?? wire?.PAIR_V);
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
  3: ({ link, store }) => ({
    version: 3,
    flow: { phoneCode: true, machineCode: true },
    open: ADAPTERS[2]({ link, store }).open,
    awaitPhone: ADAPTERS[2]({ link, store }).awaitPhone,
    // link.confirmCode: one try; a wrong code throws "the code does not match the one on the phone..." and ends the
    // pairing. Then the machine code goes to the page, and the phone has until the pairing expires to confirm it
    async confirm(hello, { code, signer, maxUsd, onMachineCode, waitS = 20 }) {
      const machineCode = link.confirmCode(hello, code);
      await onMachineCode?.(machineCode);
      await link.awaitConfirm(hello, { waitS });
      await link.completePairing(hello, { signer, approve: { mode: 'full', maxUsd } });
    },
  }),
};

export const PAIRING_VERSIONS = Object.keys(ADAPTERS).map(Number);
/** The pairing strings the known versions hand over (v2: lc2_ + 196 base64url characters, no secret in it). */
export const PAIRING_STRING_RE = /^lc2_[A-Za-z0-9_-]{196}$/;
/** A machine-shown confirmation code (v3), as the status passes it on: short, letters and digits only. */
export const MACHINE_CODE_RE = /^[A-Za-z0-9-]{4,16}$/;
