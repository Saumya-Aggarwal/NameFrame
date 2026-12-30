import { Resend } from "resend";
import nodemailer from "nodemailer";
import { prisma } from "@/lib/db";
import { decryptText } from "@/lib/security/crypto";
import { EmailProvider } from "@/generated/prisma/enums";
import { DeliveryFailureCode, mapFailureCode } from "@/lib/delivery/error-codes";

export type SendEmailInput = {
  to: string;
  subject: string;
  html: string;
  attachments?: Array<{ filename: string; contentBase64: string }>;
  // Resend ignores a repeat of the same key for 24 hours.
  idempotencyKey?: string;
};

export type SendEmailResult = {
  ok: boolean;
  provider: EmailProvider;
  providerMessageId?: string;
  errorMessage?: string;
  failureCode?: DeliveryFailureCode;
};

export async function sendWithResend(input: SendEmailInput): Promise<SendEmailResult> {
  if (!process.env.RESEND_API_KEY) {
    return {
      ok: false,
      provider: EmailProvider.RESEND,
      errorMessage: "RESEND_API_KEY missing",
      failureCode: "PROVIDER_REJECTED",
    };
  }

  const fromValue =
    process.env.RESEND_FROM ||
    (process.env.NEXT_PUBLIC_RESEND_FROM_EMAIL
      ? `NameFrame <noreply@${process.env.NEXT_PUBLIC_RESEND_FROM_EMAIL}>`
      : null);

  if (!fromValue) {
    return {
      ok: false,
      provider: EmailProvider.RESEND,
      errorMessage: "RESEND_FROM missing",
      failureCode: "PROVIDER_REJECTED",
    };
  }

  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const result = await resend.emails.send(
      {
        from: fromValue,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        attachments: (input.attachments || []).map((a) => ({
          filename: a.filename,
          content: a.contentBase64,
        })),
      },
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined
    );

    if (result.error) {
      return {
        ok: false,
        provider: EmailProvider.RESEND,
        errorMessage: result.error.message || "Resend send failed",
        failureCode: mapFailureCode(result.error.message || "Resend send failed"),
      };
    }

    return {
      ok: true,
      provider: EmailProvider.RESEND,
      providerMessageId: typeof result.data?.id === "string" ? result.data.id : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      provider: EmailProvider.RESEND,
      errorMessage: error instanceof Error ? error.message : "Resend send exception",
      failureCode: mapFailureCode(error instanceof Error ? error.message : "Resend send exception"),
    };
  }
}

async function pickRandomActiveSmtpCredential() {
  const available = await prisma.smtpCredentialPool.findMany({
    where: { active: true },
    orderBy: { updatedAt: "asc" },
    take: 5,
  });
  const filtered = available.filter((item) => item.sendCount < item.sendLimit);

  if (!filtered.length) return null;
  const index = Math.floor(Math.random() * filtered.length);
  return filtered[index] ?? null;
}

export async function sendWithNodemailerPool(input: SendEmailInput): Promise<SendEmailResult> {
  const credential = await pickRandomActiveSmtpCredential();
  if (!credential) {
    return {
      ok: false,
      provider: EmailProvider.NODEMAILER,
      errorMessage: "No active SMTP credential available",
      failureCode: "SMTP_POOL_EXHAUSTED",
    };
  }

  let messageHandedOver = false;
  try {
    const transporter = nodemailer.createTransport({
      host: credential.host,
      port: credential.port,
      secure: credential.secure,
      auth: {
        user: credential.username,
        pass: decryptText(credential.passwordEncrypted),
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 30000,
    });
    // Nodemailer opens this stream only once it is connected and logged in.
    transporter.use("stream", (mail, done) => {
      const createReadStream = mail.message.createReadStream.bind(mail.message);
      mail.message.createReadStream = (options) => {
        messageHandedOver = true;
        return createReadStream(options);
      };
      done();
    });

    const info = await transporter.sendMail({
      from: process.env.NODEMAILER_FROM || credential.username,
      to: input.to,
      subject: input.subject,
      html: input.html,
      attachments: (input.attachments || []).map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.contentBase64, "base64"),
      })),
    });

    // The email is out, so a failure to count it must not trigger a second one.
    const newCount = credential.sendCount + 1;
    await prisma.smtpCredentialPool
      .update({
        where: { id: credential.id },
        data: {
          sendCount: newCount,
          active: newCount < credential.sendLimit,
        },
      })
      .catch((error) => {
        console.error("[delivery/provider] could not update SMTP send count", {
          credentialId: credential.id,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      });

    return {
      ok: true,
      provider: EmailProvider.NODEMAILER,
      providerMessageId: info.messageId,
    };
  } catch (error) {
    // Without a refusal from the server, a message it was given may have gone out.
    const refused = Boolean((error as { responseCode?: number })?.responseCode);
    return {
      ok: false,
      provider: EmailProvider.NODEMAILER,
      errorMessage: error instanceof Error ? error.message : "Nodemailer send failed",
      failureCode: messageHandedOver && !refused
        ? "MAYBE_SENT"
        : mapFailureCode(error instanceof Error ? error.message : "Nodemailer send failed"),
    };
  }
}

export async function sendWithProviderFallback(input: SendEmailInput): Promise<SendEmailResult> {
  const nodemailerStartedAt = Date.now();
  const nodemailerResult = await sendWithNodemailerPool(input);
  console.log("[delivery/provider] nodemailer primary result", {
    to: input.to,
    ok: nodemailerResult.ok,
    durationMs: Date.now() - nodemailerStartedAt,
    error: nodemailerResult.ok ? null : nodemailerResult.errorMessage,
    failureCode: nodemailerResult.failureCode,
  });
  // Don't send through a second provider what the first may have delivered.
  if (nodemailerResult.ok || nodemailerResult.failureCode === "MAYBE_SENT") return nodemailerResult;

  const resendStartedAt = Date.now();
  const resendResult = await sendWithResend(input);
  console.log("[delivery/provider] resend fallback result", {
    to: input.to,
    ok: resendResult.ok,
    durationMs: Date.now() - resendStartedAt,
    error: resendResult.ok ? null : resendResult.errorMessage,
    failureCode: resendResult.failureCode,
  });
  return resendResult;
}
