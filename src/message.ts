import { randomUUID } from "node:crypto";

export function envelopeAddress(value: string): string | null {
  if (/[\r\n\x00-\x1f\x7f]/.test(value)) return null;
  const address = value.trim().toLowerCase();
  const [local, domain, extra] = address.split("@");
  if (!local || !domain || extra !== undefined || local.length > 64 || address.length > 254) return null;
  if (!/^[a-z0-9!#$%&'*+\-/=?^_`{|}~.]+$/i.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  if (domain.split(".").length < 2 || !domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  return address;
}

function encodeHeader(value: string): string {
  return value.match(/.{1,10}/gu)?.map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`).join("\r\n ") ?? "";
}

export function composeMail(
  from: string, recipients: string[], subject: string, text: string,
  { allowEmptyRecipients = false, senderName = "", replyTo }: { allowEmptyRecipients?: boolean; senderName?: string; replyTo?: string } = {},
) {
  const sender = envelopeAddress(from);
  const normalized = recipients.map(envelopeAddress);
  const replyAddress = replyTo === undefined ? undefined : envelopeAddress(replyTo);
  if (!sender || replyAddress === null || normalized.some((address) => !address) || (!allowEmptyRecipients && !normalized.length)) {
    throw new Error("Enter valid email addresses.");
  }
  if (/[\x00-\x1f\x7f]/.test(subject) || subject.length > 200) throw new Error("Use a single-line subject of 200 characters or fewer.");
  const to = [...new Set(normalized as string[])];
  const queueId = randomUUID();
  const messageId = `${queueId}@${sender.split("@")[1]}`;
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(senderName) || senderName.length > 100) throw new Error("Invalid sender name.");
  const fromHeader = senderName ? `${encodeHeader(senderName)} <${sender}>` : sender;
  const encodedSubject = encodeHeader(subject);
  const body = Buffer.from(text, "utf8").toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
  return {
    from: sender,
    recipients: to,
    queueId,
    raw: [
      `From: ${fromHeader}`, `To: ${to.join(",\r\n ")}`, ...(replyAddress ? [`Reply-To: ${replyAddress}`] : []),
      `Subject: ${encodedSubject}`, `Message-ID: <${messageId}>`,
      `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64", "", body,
    ].join("\r\n"),
  };
}
