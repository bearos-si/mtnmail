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

export function composeMail(from: string, recipients: string[], subject: string, text: string, allowEmptyRecipients = false) {
  const sender = envelopeAddress(from);
  const normalized = recipients.map(envelopeAddress);
  if (!sender || normalized.some((address) => !address) || (!allowEmptyRecipients && !normalized.length)) {
    throw new Error("Enter valid email addresses.");
  }
  if (/[\x00-\x1f\x7f]/.test(subject) || subject.length > 200) throw new Error("Use a single-line subject of 200 characters or fewer.");
  const to = [...new Set(normalized as string[])];
  const queueId = randomUUID();
  const messageId = `${queueId}@${sender.split("@")[1]}`;
  const encodedSubject = subject.match(/.{1,10}/gu)?.map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`).join("\r\n ") ?? "";
  const body = Buffer.from(text, "utf8").toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
  return {
    from: sender,
    recipients: to,
    queueId,
    raw: [
      `From: ${sender}`, `To: ${to.join(",\r\n ")}`, `Subject: ${encodedSubject}`, `Message-ID: <${messageId}>`,
      `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64", "", body,
    ].join("\r\n"),
  };
}
