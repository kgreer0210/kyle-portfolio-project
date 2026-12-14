import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { webAuthnConfig } from "../config";

// Locks in @simplewebauthn/server 14.2 behavior the passkey routes rely on.
// See src/app/api/auth/passkey/register/options/route.ts and
// src/app/api/auth/passkey/authenticate/verify/route.ts.

const COSE = { ES256: -7, ES384: -35, EdDSA: -8, RS256: -257 } as const;

describe("SimpleWebAuthn 14.2 defaults used by /api/auth/passkey", () => {
  it("offers ES384 and still offers ES256 and RS256 when registering", async () => {
    // Same arguments as the register/options route (no supportedAlgorithmIDs).
    const options = await generateRegistrationOptions({
      rpID: webAuthnConfig.rpID,
      rpName: webAuthnConfig.rpName,
      userName: "client@example.com",
      userDisplayName: "client@example.com",
      attestationType: "none",
      excludeCredentials: [],
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred",
      },
    });

    const algs = options.pubKeyCredParams.map((p) => p.alg);
    // 14.2 adds ES384, preferred over EdDSA, ES256 and RS256.
    expect(algs).toContain(COSE.ES384);
    expect(algs.indexOf(COSE.ES384)).toBeLessThan(algs.indexOf(COSE.ES256));
    // Existing platform authenticators (ES256) and Windows Hello (RS256) must
    // still be able to register.
    expect(algs).toContain(COSE.ES256);
    expect(algs).toContain(COSE.RS256);
  });

  it("verifies with a numeric stored counter and rejects a string or negative one", async () => {
    // 14.2 throws instead of verifying when credential.counter is not a
    // number >= 0. webauthn.credentials.counter is BIGINT, which PostgREST
    // returns as a JSON number, so the authenticate/verify route passes it
    // straight through. This guards that contract with a real signed
    // assertion from a throwaway P-256 key.
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const jwk = publicKey.export({ format: "jwk" });
    const cosePublicKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, COSE.ES256], // alg
        [-1, 1], // crv: P-256
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]),
    );

    const challenge = "test-challenge";
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(challenge).toString("base64url"),
        origin: webAuthnConfig.origin,
        crossOrigin: false,
      }),
    );
    const signCount = Buffer.alloc(4);
    signCount.writeUInt32BE(6);
    const authenticatorData = Buffer.concat([
      createHash("sha256").update(webAuthnConfig.rpID).digest(),
      Buffer.from([0x05]), // UP + UV
      signCount,
    ]);
    const signature = sign(
      "sha256",
      Buffer.concat([
        authenticatorData,
        createHash("sha256").update(clientDataJSON).digest(),
      ]),
      privateKey,
    );

    const credentialId = "dGVzdC1jcmVkZW50aWFs";
    const verify = (counter: unknown) =>
      verifyAuthenticationResponse({
        response: {
          id: credentialId,
          rawId: credentialId,
          type: "public-key",
          clientExtensionResults: {},
          response: {
            clientDataJSON: clientDataJSON.toString("base64url"),
            authenticatorData: authenticatorData.toString("base64url"),
            signature: signature.toString("base64url"),
          },
        },
        expectedChallenge: Buffer.from(challenge).toString("base64url"),
        expectedOrigin: webAuthnConfig.origin,
        expectedRPID: webAuthnConfig.rpID,
        credential: {
          id: credentialId,
          publicKey: cosePublicKey,
          // Deliberately unchecked: simulates a DB value of the wrong type.
          counter: counter as number,
        },
      });

    const ok = await verify(5);
    expect(ok.verified).toBe(true);
    expect(ok.authenticationInfo.newCounter).toBe(6);

    await expect(verify("5")).rejects.toThrow(/counter/i);
    await expect(verify(-1)).rejects.toThrow(/counter/i);
  });
});
