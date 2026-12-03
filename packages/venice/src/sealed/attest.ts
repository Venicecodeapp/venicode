import { NotImplementedError } from "../errors.js";
import type { ModelInfo } from "../types.js";

/**
 * E2EE handshake against a Venice TEE enclave.
 *
 * Documented flow (docs.venice.ai/overview/privacy):
 *   1. fetch attestation for the target model
 *   2. verify the nonce we supplied is echoed back
 *   3. verify enclave evidence (NEAR AI Cloud / Phala dstack)
 *   4. derive a key and encrypt system + user messages to the enclave
 *   5. send with X-Venice-TEE-* headers
 *   6. verify and decrypt the streamed response
 *
 * Deliberately unimplemented until M0/S2 confirms E2EE and tool calling
 * work together. Writing the crypto before that answer risks building the
 * one thing that cannot be used.
 */
export async function attest(_model: ModelInfo): Promise<never> {
  throw new NotImplementedError(
    "sealed transport is not wired yet — needs M0/S2 (E2EE + tool calling) confirmed",
  );
}
