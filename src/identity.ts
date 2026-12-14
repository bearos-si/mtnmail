import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, type JWTPayload } from "jose";
import type { IdentityConfig } from "./config.js";

const identityKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"));
const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

export class IdentityError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type IdentityTokens = { idToken: string; refreshToken: string };
export type IdentityClaims = {
  sub: string;
  email: string;
  emailVerified: boolean;
  provider: "password" | "google.com";
};

export function createIdentityClient(config: IdentityConfig, transport: typeof fetch = fetch) {
  async function call(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await transport(`https://identitytoolkit.googleapis.com/v1/accounts:${method}?key=${encodeURIComponent(config.apiKey)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      result = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new IdentityError(503, "Sign-in is temporarily unavailable.");
    }
    if (!response.ok) {
      const raw = typeof (result.error as { message?: string } | undefined)?.message === "string" ? (result.error as { message: string }).message : "";
      const code = /^[A-Z0-9_]+/.exec(raw)?.[0] ?? "";
      if (code === "EMAIL_EXISTS" || code === "EMAIL_ALREADY_EXISTS") throw new IdentityError(409, "That email already has an account. Sign in instead.");
      if (code === "EMAIL_NOT_FOUND" || code === "INVALID_PASSWORD" || code === "INVALID_LOGIN_CREDENTIALS") {
        throw new IdentityError(401, "The email or password is wrong.");
      }
      if (code === "WEAK_PASSWORD" || code === "PASSWORD_DOES_NOT_MEET_REQUIREMENTS") throw new IdentityError(400, "Use a stronger password.");
      throw new IdentityError(response.status >= 500 ? 503 : 400, "Sign-in could not be completed.");
    }
    return result;
  }

  function tokens(value: Record<string, unknown>): IdentityTokens {
    if (typeof value.idToken !== "string" || typeof value.refreshToken !== "string") {
      throw new IdentityError(503, "Sign-in is temporarily unavailable.");
    }
    return { idToken: value.idToken, refreshToken: value.refreshToken };
  }

  async function claims(token: string): Promise<IdentityClaims> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, identityKeys, {
        issuer: `https://securetoken.google.com/${config.projectId}`,
        audience: config.projectId,
        algorithms: ["RS256"],
      }));
    } catch {
      throw new IdentityError(401, "The identity could not be verified.");
    }
    const provider = (payload.firebase as { sign_in_provider?: string } | undefined)?.sign_in_provider;
    if (typeof payload.sub !== "string" || typeof payload.email !== "string" || typeof payload.email_verified !== "boolean" || (provider !== "password" && provider !== "google.com")) {
      throw new IdentityError(401, "The identity could not be verified.");
    }
    return { sub: payload.sub, email: payload.email.toLowerCase(), emailVerified: payload.email_verified, provider };
  }

  let adminToken: { token: string; expiresAt: number } | null = null;

  async function serviceAccountToken(): Promise<string> {
    const serviceAccount = config.serviceAccount;
    if (!serviceAccount) throw new IdentityError(503, "Google identity deletion is not configured.");
    if (adminToken && adminToken.expiresAt > Date.now() + 60000) return adminToken.token;
    let key: Awaited<ReturnType<typeof importPKCS8>>;
    try {
      key = await importPKCS8(serviceAccount.privateKey, "RS256");
    } catch {
      throw new IdentityError(503, "Google identity deletion is not configured.");
    }
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform" })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(serviceAccount.clientEmail)
      .setSubject(serviceAccount.clientEmail)
      .setAudience(serviceAccount.tokenUri)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key);
    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await transport(serviceAccount.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
        signal: AbortSignal.timeout(15000),
      });
      result = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new IdentityError(503, "Google identity deletion is temporarily unavailable.");
    }
    if (!response.ok || typeof result.access_token !== "string") throw new IdentityError(503, "Google identity deletion is not configured.");
    adminToken = { token: result.access_token, expiresAt: Date.now() + (typeof result.expires_in === "number" ? result.expires_in : 3600) * 1000 };
    return adminToken.token;
  }

  async function deleteUser(localId: string): Promise<void> {
    const token = await serviceAccountToken();
    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await transport(`https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/accounts:delete`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ localId }),
        signal: AbortSignal.timeout(15000),
      });
      result = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new IdentityError(503, "Google identity deletion is temporarily unavailable.");
    }
    if (response.ok) return;
    const raw = typeof (result.error as { message?: string } | undefined)?.message === "string" ? (result.error as { message: string }).message : "";
    const code = /^[A-Z0-9_]+/.exec(raw)?.[0] ?? "";
    if (code === "USER_NOT_FOUND" || code === "LOCAL_ID_NOT_FOUND") return;
    throw new IdentityError(response.status >= 500 ? 503 : 502, "Google identity could not delete the user.");
  }

  return {
    claims,
    deleteUser,
    async password(email: string, password: string, signup: boolean): Promise<IdentityTokens> {
      return tokens(await call(signup ? "signUp" : "signInWithPassword", { email, password, returnSecureToken: true }));
    },
    async google(credential: string, nonce: string, origin: string): Promise<IdentityTokens> {
      try {
        const { payload } = await jwtVerify(credential, googleKeys, {
          issuer: ["accounts.google.com", "https://accounts.google.com"],
          audience: config.googleClientId,
          algorithms: ["RS256"],
        });
        if (payload.nonce !== nonce) throw new Error("nonce");
      } catch {
        throw new IdentityError(401, "Google sign-in could not be verified.");
      }
      return tokens(await call("signInWithIdp", {
        requestUri: origin,
        postBody: new URLSearchParams({ id_token: credential, providerId: "google.com" }).toString(),
        returnSecureToken: true,
        returnIdpCredential: false,
      }));
    },
    async sendVerification(idToken: string, origin: string): Promise<void> {
      await call("sendOobCode", { requestType: "VERIFY_EMAIL", idToken, continueUrl: `${origin}/users` });
    },
    async resetPassword(email: string, origin: string): Promise<void> {
      try {
        await call("sendOobCode", { requestType: "PASSWORD_RESET", email, continueUrl: `${origin}/users` });
      } catch (error) {
        if (error instanceof IdentityError && error.status === 400) return;
        throw error;
      }
    },
  };
}
