// SPDX-License-Identifier: MPL-2.0

import { ApiClient, ApiError } from "../../src/core/api/client";
import { NOW } from "./helpers";

const PROOF = {
  deviceId: "device-1",
  deviceTimestamp: NOW / 1_000,
  deviceNonce: "nonce-base64url",
  deviceSignature: "signature-base64url",
};
const DATE = "Wed, 26 Aug 2026 12:00:00 GMT";

const answering = (status: number, body: string, headers: Record<string, string>) =>
  new ApiClient(
    async () => new Response(body, { status, headers }),
    "https://api.example.invalid",
    1_000,
  );

/** The refusal of a session, as the server or what stands before it writes its headers. */
async function refusal(
  headers: Record<string, string>,
  status = 403,
  body = '{"error":"device_proof_invalid"}',
) {
  return answering(status, body, headers)
    .createProxySession("token", "location", PROOF)
    .catch((error: unknown) => error);
}

describe("the time of the server which a refusal carries", () => {
  it("is read from the date of a refusal", async () => {
    expect(new Date(NOW).toUTCString()).toBe(DATE);
    const error = await refusal({ Date: DATE });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "device_proof_invalid", status: 403, serverTime: NOW });
  });

  it("stays unknown without a date which can be relied on", async () => {
    // A server or a proxy may leave it out; a date with an age is the one of a copy.
    const undated: Record<string, string>[] = [
      {},
      { Date: "" },
      { Date: "yesterday" },
      { Date: "1787745600" },
      { Date: DATE, Age: "0" },
      { Date: DATE, Age: "3600" },
    ];
    for (const headers of undated) {
      const error = await refusal(headers);
      expect(error, JSON.stringify(headers)).toMatchObject({ code: "device_proof_invalid" });
      expect((error as ApiError).serverTime, JSON.stringify(headers)).toBeUndefined();
    }
  });

  it("is not looked for in an answer which refuses nothing", async () => {
    const error = await answering(503, "{}", { Date: DATE })
      .getProfile("token")
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).serverTime).toBeUndefined();
  });
});
