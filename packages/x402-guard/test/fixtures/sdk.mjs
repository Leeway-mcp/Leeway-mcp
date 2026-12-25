// Which x402 client SDK the suites run against.
//
// Default: the local stand-ins in test/standins/ (re-implemented from the published @x402/* 2.35.0 code; nothing
// third-party is installed or run). With X402_GUARD_SDK_DIR set to a scratch folder in which the owner allowed the real
// packages to be installed (`npm install @x402/fetch@2.35.0 @x402/axios@2.35.0 @x402/core@2.35.0 axios`, see the
// release report), the suites import those instead. Nothing here installs anything.
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const dir = process.env.X402_GUARD_SDK_DIR;

export async function loadSdks() {
  if (!dir) {
    const fetchSdk = await import('../standins/x402-fetch.mjs');
    const axiosSdk = await import('../standins/x402-axios.mjs');
    return { real: false, fetchSdk, axiosSdk, versions: { '@x402/fetch': 'stand-in 2.35.0', '@x402/axios': 'stand-in 2.35.0' } };
  }
  const req = createRequire(path.join(path.resolve(dir), 'package.json'));
  const load = async (name) => import(pathToFileURL(req.resolve(name)).href);
  const version = (name) => { try { return req(`${name}/package.json`).version; } catch { return 'unknown'; } };
  const fetchSdk = await load('@x402/fetch');
  const axiosMod = await load('@x402/axios');
  const axios = (await load('axios')).default;
  const axiosSdk = { ...axiosMod, createAxios: (defaults) => axios.create(defaults) };
  const versions = Object.fromEntries(['@x402/fetch', '@x402/axios', '@x402/core', 'axios'].map((n) => [n, version(n)]));
  console.log(`(real SDK from ${dir}: ${JSON.stringify(versions)})`);
  return { real: true, fetchSdk, axiosSdk, versions };
}

/**
 * The SDK module as an app passes it, with a probe: every x402Client the guard builds, and how many payloads they signed
 * themselves (counted with the SDK's own onAfterPaymentCreation hook, so it works on the real SDK too).
 */
export function spySdk() {
  const instances = [];
  const spy = (mod) => ({
    ...mod,
    x402Client: class extends mod.x402Client {
      constructor(...a) {
        super(...a);
        this.signedHere = 0;
        if (typeof this.onAfterPaymentCreation === 'function') this.onAfterPaymentCreation(async () => { this.signedHere++; });
        instances.push(this);
      }
    },
  });
  return { spy, instances, signed: () => instances.reduce((n, c) => n + c.signedHere, 0) };
}
