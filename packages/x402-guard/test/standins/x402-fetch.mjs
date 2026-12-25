// LOCAL STAND-IN for @x402/fetch 2.35.0 (not the real package). wrapFetchWithPayment follows the published
// dist/esm/index.mjs of 2.35.0 step for step (https://unpkg.com/@x402/fetch@2.35.0/dist/esm/index.mjs, read
// 2026-12-25): request, 402 -> parse -> handlePaymentRequired(paymentRequired, requestUrl) -> retry with the hook's
// headers and return unless that answer is 402 -> "Payment already attempted" check -> client.createPaymentPayload ->
// paid retry -> processPaymentResult -> one recovered retry. Body size caps (readLimitedText) are not reproduced.
import { x402Client, x402HTTPClient } from './x402-core-client.mjs';
export { x402Client, x402HTTPClient };

export function wrapFetchWithPayment(fetch, client) {
  const httpClient = client instanceof x402HTTPClient ? client : new x402HTTPClient(client);
  return async (input, init) => {
    const request = new Request(input, init);
    const clonedRequest = request.clone();
    const response = await fetch(request);
    if (response.status !== 402) return response;
    const responseText = await response.text();
    let paymentRequired;
    try {
      const getHeader = (name) => response.headers.get(name);
      let body;
      try { if (responseText) body = JSON.parse(responseText); } catch { /* not JSON */ }
      paymentRequired = httpClient.getPaymentRequiredResponse(getHeader, body);
    } catch (error) {
      throw Object.assign(new Error(`Failed to parse payment requirements: ${error instanceof Error ? error.message : 'Unknown error'}`), { cause: error });
    }
    const requestUrl = response.url || request.url;
    const hookHeaders = await httpClient.handlePaymentRequired(paymentRequired, requestUrl);
    if (hookHeaders) {
      const hookRequest = clonedRequest.clone();
      for (const [key, value] of Object.entries(hookHeaders)) hookRequest.headers.set(key, value);
      const hookResponse = await fetch(hookRequest);
      if (hookResponse.status !== 402) return hookResponse;
      await hookResponse.text();
    }
    if (clonedRequest.headers.has('PAYMENT-SIGNATURE') || clonedRequest.headers.has('X-PAYMENT')) throw new Error('Payment already attempted');
    let paymentPayload;
    try { paymentPayload = await client.createPaymentPayload(paymentRequired); } catch (error) {
      let detail = 'Unknown error';
      if (error instanceof Error) detail = error.message.trim() ? error.message : error.name.trim() || 'Error';
      throw Object.assign(new Error(`Failed to create payment payload: ${detail}`), { cause: error });
    }
    const paymentHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);
    for (const [key, value] of Object.entries(paymentHeaders)) clonedRequest.headers.set(key, value);
    const secondResponse = await fetch(clonedRequest.clone());
    const result = await httpClient.processPaymentResult(paymentPayload, (name) => secondResponse.headers.get(name), secondResponse.status);
    if (result.recovered) {
      if (secondResponse.status === 402) await secondResponse.text();
      const freshPayload = await client.createPaymentPayload(paymentRequired);
      const retryHeaders = httpClient.encodePaymentSignatureHeader(freshPayload);
      for (const [k, v] of Object.entries(retryHeaders)) clonedRequest.headers.set(k, v);
      const retryResponse = await fetch(clonedRequest);
      await httpClient.processPaymentResult(freshPayload, (name) => retryResponse.headers.get(name), retryResponse.status);
      return retryResponse;
    }
    return secondResponse;
  };
}
export function wrapFetchWithPaymentFromConfig(fetch, config) { return wrapFetchWithPayment(fetch, x402Client.fromConfig(config)); }
