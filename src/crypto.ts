import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual, generateKeyPair } from "node:crypto";
import { promisify } from "node:util";

const deriveKey = promisify(scrypt);
const generateKeypair = promisify(generateKeyPair);

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("base64url");
  const hash = (await deriveKey(password, salt, 32) as Buffer).toString("base64url");
  return `scrypt$${salt}$${hash}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const actual = await deriveKey(password, salt, 32) as Buffer;
  const expected = Buffer.from(hash, "base64url");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function sealSecret(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${body.toString("base64url")}`;
}

export function openSecret(key: Buffer, stored: string): string {
  if (!stored.startsWith("v1.")) return stored;
  const parts = stored.split(".");
  if (parts.length !== 4) throw new Error("The stored secret is damaged.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1]!, "base64url"));
  decipher.setAuthTag(Buffer.from(parts[2]!, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(parts[3]!, "base64url")), decipher.final()]).toString("utf8");
}

export function stripeSignatureMatches(secret: string, payload: string, header: string, now = Date.now()): boolean {
  const fields = header.split(",").map((part) => part.trim());
  const timestamp = fields.find((part) => part.startsWith("t="))?.slice(2);
  const signatures = fields.filter((part) => part.startsWith("v1=")).map((part) => part.slice(3));
  if (!timestamp || !signatures.length) return false;
  const age = Math.abs(now / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const expectedBuf = Buffer.from(expected);
  return signatures.some((signature) => {
    const actual = Buffer.from(signature);
    return actual.length === expectedBuf.length && timingSafeEqual(actual, expectedBuf);
  });
}

export type DkimAlgorithm = "rsa" | "ed25519";

export function dkimAlgorithm(publicB64: string): DkimAlgorithm {
  // Ed25519 DNS records store the raw 32-byte key. Existing RSA records store the DER public key.
  return Buffer.from(publicB64, "base64").length === 32 ? "ed25519" : "rsa";
}

export async function dkimKeypair(algorithm: DkimAlgorithm = "rsa"): Promise<{ publicB64: string; privatePem: string }> {
  if (algorithm === "ed25519") {
    const pair = await generateKeypair("ed25519", {
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    return { publicB64: pair.publicKey.subarray(-32).toString("base64"), privatePem: pair.privateKey };
  }
  const pair = await generateKeypair("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const body = pair.publicKey
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");
  return { publicB64: body, privatePem: pair.privateKey };
}
