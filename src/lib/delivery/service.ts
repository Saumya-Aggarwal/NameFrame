import { prisma } from "@/lib/db";
import { buildParticipantCertificate } from "@/lib/certificate/pipeline";
import { generateCertificateEmail } from "@/app/api/send-email/emailTemplate";
import { SendEmailResult, sendWithProviderFallback } from "@/lib/delivery/providers";
import { DeliveryFailureCode, mapFailureCode } from "@/lib/delivery/error-codes";
import {
  DeliveryJobStatus,
  DeliveryMode,
  DeliveryQueueEventStatus,
  DeliveryQueueItemStatus,
  DeliveryQueueTier,
  DeliveryAttemptStatus,
  EmailProvider,
} from "@/generated/prisma/enums";

type EnqueueInput = {
  eventId: string;
  requestedById: string;
  tier: DeliveryQueueTier;
  scheduledFor?: Date | null;
  subject: string;
  transcript: string;
};

type QueueTickInput = {
  maxEventsPerTick?: number;
  timeBudgetMs?: number;
};

const DEFAULT_MAX_EVENTS_PER_TICK = 1;
// Routes that process the queue may run for 300 seconds. Stop starting new
// sends well before that, so a run is never cut off in the middle of one.
const DEFAULT_TIME_BUDGET_MS = 220 * 1000;
// Longer than any run can last, so a RUNNING batch this old has crashed.
const STALE_RUN_MS = 10 * 60 * 1000;
// A batch nobody started for this long is failed instead of sent, so that
// people don't get old emails by surprise after an outage.
const MAX_START_DELAY_MS = 72 * 60 * 60 * 1000;
const MAX_ITEM_ATTEMPTS = 3;
// lastError of an item while its email is being sent.
const IN_FLIGHT = "IN_FLIGHT";
const NOT_IN_FLIGHT = { OR: [{ lastError: null }, { lastError: { not: IN_FLIGHT } }] };
const NON_RETRYABLE_FAILURE_CODES: ReadonlySet<DeliveryFailureCode> = new Set([
  "INVALID_EMAIL",
  "SMTP_POOL_EXHAUSTED",
  "PROVIDER_REJECTED",
  "MAYBE_SENT",
]);

function now() {
  return new Date();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function promoteRegularToPriority(enqueuedAt: Date) {
  const ageMs = now().getTime() - enqueuedAt.getTime();
  return ageMs >= 18 * 60 * 60 * 1000;
}

async function assertEventOwner(eventId: string, userId: string) {
  const event = await prisma.event.findFirst({
    where: { id: eventId, userId },
    select: { id: true, title: true },
  });
  if (!event) throw new Error("Event not found or unauthorized");
  return event;
}

export async function enqueueEventBatch(input: EnqueueInput) {
  await assertEventOwner(input.eventId, input.requestedById);

  return prisma.$transaction(
    async (tx) => {
      // Two quick clicks must not create two batches for the same people.
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${input.eventId} FOR UPDATE`;

      const existingPending = await tx.deliveryQueueEvent.findFirst({
        where: {
          eventId: input.eventId,
          status: { in: [DeliveryQueueEventStatus.PENDING, DeliveryQueueEventStatus.RUNNING] },
        },
        select: { id: true },
      });

      if (existingPending) {
        return { queueEventId: existingPending.id, alreadyQueued: true };
      }

      const participants = await tx.participant.findMany({
        where: { eventId: input.eventId, emailed: false },
        select: { id: true },
      });

      const queueEvent = await tx.deliveryQueueEvent.create({
        data: {
          eventId: input.eventId,
          requestedById: input.requestedById,
          tier: input.tier,
          status: DeliveryQueueEventStatus.PENDING,
          scheduledFor: input.scheduledFor ?? null,
          subject: input.subject,
          transcript: input.transcript,
          items: {
            create: participants.map((participant) => ({
              participantId: participant.id,
              status: DeliveryQueueItemStatus.PENDING,
              lastError: null,
            })),
          },
        },
        select: { id: true },
      });

      return { queueEventId: queueEvent.id, alreadyQueued: false };
    },
    { maxWait: 10000, timeout: 30000 }
  );
}

export async function sendSingleParticipant(input: {
  eventId: string;
  participantId: string;
  requestedById: string;
  subject: string;
  transcript: string;
}) {
  const startedAt = Date.now();
  await assertEventOwner(input.eventId, input.requestedById);
  const participant = await prisma.participant.findUnique({
    where: { id: input.participantId },
    select: { id: true, name: true, email: true, eventId: true },
  });
  if (!participant || participant.eventId !== input.eventId) {
    throw new Error("Participant not found for event");
  }

  const job = await prisma.deliveryJob.create({
    data: {
      eventId: input.eventId,
      provider: EmailProvider.NODEMAILER,
      mode: DeliveryMode.SINGLE,
      status: DeliveryJobStatus.RUNNING,
      startedAt: now(),
      batchSize: 1,
    },
  });

  const delays = [0, 15000, 60000];
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const attemptStartedAt = Date.now();
    if (delays[attempt - 1] > 0) await sleep(delays[attempt - 1]);

    try {
      const buildStartedAt = Date.now();
      const built = await buildParticipantCertificate({
        userId: input.requestedById,
        eventId: input.eventId,
        participantId: input.participantId,
      });
      const buildDurationMs = Date.now() - buildStartedAt;

      const certFetchStartedAt = Date.now();
      const certResponse = await fetch(built.certificateUrl);
      if (!certResponse.ok) throw new Error("Certificate fetch failed");
      const certBytes = await certResponse.arrayBuffer();
      const certFetchDurationMs = Date.now() - certFetchStartedAt;
      const certBase64 = Buffer.from(certBytes).toString("base64");

      const html = generateCertificateEmail({
        subject: input.subject,
        eventTitle: built.event.title,
        participantName: built.participant.name,
        transcript: input.transcript,
        certificateUrl: built.certificateUrl,
        verificationCode: built.verificationCode,
      });

      const providerSendStartedAt = Date.now();
      const sendResult = await sendWithProviderFallback({
        to: built.participant.email,
        subject: input.subject,
        html,
        attachments: [
          {
            filename: `${built.participant.name.replace(/\s+/g, "_")}_certificate.png`,
            contentBase64: certBase64,
          },
        ],
      });
      const providerSendDurationMs = Date.now() - providerSendStartedAt;
      console.log("[delivery/single] attempt result", {
        eventId: input.eventId,
        participantId: input.participantId,
        attempt,
        ok: sendResult.ok,
        provider: sendResult.provider,
        buildDurationMs,
        certFetchDurationMs,
        providerSendDurationMs,
        totalAttemptDurationMs: Date.now() - attemptStartedAt,
        error: sendResult.ok ? null : sendResult.errorMessage,
        failureCode: sendResult.failureCode,
      });

      await prisma.deliveryAttempt.create({
        data: {
          participantId: participant.id,
          jobId: job.id,
          provider: sendResult.provider,
          status: sendResult.ok ? DeliveryAttemptStatus.SENT : DeliveryAttemptStatus.FAILED,
          attemptNo: attempt,
          providerMessageId: sendResult.providerMessageId ?? null,
          errorMessage: sendResult.errorMessage ?? null,
          sentAt: sendResult.ok ? now() : null,
        },
      });

      if (sendResult.ok) {
        await prisma.participant.update({
          where: { id: participant.id },
          data: { emailed: true },
        });
        await prisma.deliveryJob.update({
          where: { id: job.id },
          data: { status: DeliveryJobStatus.COMPLETED, completedAt: now() },
        });
        return { success: true };
      }

      lastError = sendResult.errorMessage || "Send failed";
      if (sendResult.failureCode && NON_RETRYABLE_FAILURE_CODES.has(sendResult.failureCode)) {
        console.error("[delivery/single] non-retryable send failure", {
          eventId: input.eventId,
          participantId: input.participantId,
          attempt,
          failureCode: sendResult.failureCode,
          error: lastError,
        });
        break;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Send failed";
      console.error("[delivery/single] attempt exception", {
        eventId: input.eventId,
        participantId: input.participantId,
        attempt,
        durationMs: Date.now() - attemptStartedAt,
        error: lastError,
      });
      await prisma.deliveryAttempt.create({
        data: {
          participantId: participant.id,
          jobId: job.id,
          provider: EmailProvider.NODEMAILER,
          status: DeliveryAttemptStatus.FAILED,
          attemptNo: attempt,
          errorMessage: lastError,
          providerMessageId: mapFailureCode(lastError),
        },
      });
    }
  }

  await prisma.deliveryJob.update({
    where: { id: job.id },
    data: { status: DeliveryJobStatus.FAILED, completedAt: now() },
  });
  console.error("[delivery/single] exhausted retries", {
    eventId: input.eventId,
    participantId: input.participantId,
    durationMs: Date.now() - startedAt,
    lastError,
  });

  return { success: false, error: lastError, failedAttempts: 3 };
}

async function pickNextQueueEvents(limit: number) {
  const eligible = await prisma.deliveryQueueEvent.findMany({
    where: {
      OR: [
        {
          status: DeliveryQueueEventStatus.PENDING,
          OR: [{ scheduledFor: null }, { scheduledFor: { lte: now() } }],
        },
        {
          status: DeliveryQueueEventStatus.RUNNING,
          startedAt: { lt: new Date(Date.now() - STALE_RUN_MS) },
        },
      ],
    },
    include: {
      items: {
        where: { status: DeliveryQueueItemStatus.PENDING },
        select: { id: true },
      },
      event: { select: { userId: true } },
    },
    orderBy: [{ enqueuedAt: "asc" }],
    take: 50,
  });

  const scored = eligible.map((q) => {
    const premiumBoost = q.tier === DeliveryQueueTier.PREMIUM ? 100000 : 0;
    const escalated = q.tier === DeliveryQueueTier.REGULAR && promoteRegularToPriority(q.enqueuedAt);
    const escalationBoost = escalated ? 50000 : 0;
    const ageBoost = Math.floor((now().getTime() - q.enqueuedAt.getTime()) / 60000);
    const participantBoost = q.items.length * 3;
    return { ...q, score: premiumBoost + escalationBoost + ageBoost + participantBoost };
  });

  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

// Takes the batch for this run. Only one run can win, and the returned start
// time identifies the winner when it hands the batch back.
async function claimQueueEvent(queueEventId: string) {
  const startedAt = now();
  const claimed = await prisma.deliveryQueueEvent.updateMany({
    where: {
      id: queueEventId,
      OR: [
        { status: DeliveryQueueEventStatus.PENDING },
        {
          status: DeliveryQueueEventStatus.RUNNING,
          startedAt: { lt: new Date(startedAt.getTime() - STALE_RUN_MS) },
        },
      ],
    },
    data: {
      status: DeliveryQueueEventStatus.RUNNING,
      startedAt,
      attemptCount: { increment: 1 },
    },
  });
  return claimed.count === 1 ? startedAt : null;
}

// An item still in flight when no run is working on it was cut off, so its
// email may have gone out. Fail it for the organizer to decide on, never resend.
async function failInterruptedItems(queueEventId: string) {
  await prisma.deliveryQueueItem.updateMany({
    where: { queueEventId, status: DeliveryQueueItemStatus.PENDING, lastError: IN_FLIGHT },
    data: {
      status: DeliveryQueueItemStatus.FAILED,
      lastError: "MAYBE_SENT:Sending was interrupted, so this email may already have been delivered",
    },
  });
}

async function findNextQueueItem(queueEventId: string) {
  return prisma.deliveryQueueItem.findFirst({
    where: { queueEventId, status: DeliveryQueueItemStatus.PENDING, ...NOT_IN_FLIGHT },
    // Fewest attempts first: failures are retried after everyone had a turn.
    orderBy: [{ attemptCount: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    include: { participant: { select: { id: true, name: true, email: true, emailed: true } } },
  });
}

type QueueItemWithParticipant = NonNullable<Awaited<ReturnType<typeof findNextQueueItem>>>;

type QueueEventPayload = {
  subject: string;
  transcript: string;
  event: { id: string; title: string; userId: string };
};

async function sendQueueItem(
  queueEvent: QueueEventPayload,
  item: QueueItemWithParticipant
): Promise<SendEmailResult> {
  const { event, subject } = queueEvent;
  const { participant } = item;
  try {
    const built = await buildParticipantCertificate({
      userId: event.userId,
      eventId: event.id,
      participantId: participant.id,
    });
    const certResponse = await fetch(built.certificateUrl, { signal: AbortSignal.timeout(20000) });
    if (!certResponse.ok) throw new Error("Certificate fetch failed");
    const certBase64 = Buffer.from(await certResponse.arrayBuffer()).toString("base64");

    const html = generateCertificateEmail({
      subject,
      eventTitle: event.title,
      participantName: participant.name,
      transcript: queueEvent.transcript
        .replace(/\{name\}/g, () => participant.name)
        .replace(/\{event\}/g, () => event.title),
      certificateUrl: built.certificateUrl,
      verificationCode: built.verificationCode,
    });

    return await sendWithProviderFallback({
      to: participant.email,
      subject,
      html,
      attachments: [
        {
          filename: `${participant.name.replace(/\s+/g, "_")}_certificate.png`,
          contentBase64: certBase64,
        },
      ],
      idempotencyKey: `delivery-queue-item/${item.id}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Send failed";
    return {
      ok: false,
      provider: EmailProvider.NODEMAILER,
      errorMessage: message,
      failureCode: mapFailureCode(message),
    };
  }
}

async function deliverQueueItem(queueEvent: QueueEventPayload, item: QueueItemWithParticipant) {
  // The organizer may have sent this one on its own while it was waiting.
  if (item.participant.emailed) {
    await prisma.deliveryQueueItem.updateMany({
      where: { id: item.id, status: DeliveryQueueItemStatus.PENDING, ...NOT_IN_FLIGHT },
      data: { status: DeliveryQueueItemStatus.SENT, lastError: null },
    });
    return;
  }

  // Record the attempt before sending, so no other run can send it as well.
  const claimed = await prisma.deliveryQueueItem.updateMany({
    where: {
      id: item.id,
      status: DeliveryQueueItemStatus.PENDING,
      attemptCount: item.attemptCount,
      ...NOT_IN_FLIGHT,
    },
    data: { attemptCount: { increment: 1 }, lastError: IN_FLIGHT, lastTriedAt: now() },
  });
  if (claimed.count === 0) return;

  const sendResult = await sendQueueItem(queueEvent, item);

  if (sendResult.ok) {
    await prisma.$transaction([
      prisma.deliveryQueueItem.update({
        where: { id: item.id },
        data: {
          status: DeliveryQueueItemStatus.SENT,
          lastError: null,
          sentAt: now(),
          provider: sendResult.provider,
          providerMessageId: sendResult.providerMessageId ?? null,
        },
      }),
      prisma.participant.update({
        where: { id: item.participantId },
        data: { emailed: true },
      }),
    ]);
    return;
  }

  const failureCode = sendResult.failureCode || "UNKNOWN";
  const giveUp =
    item.attemptCount + 1 >= MAX_ITEM_ATTEMPTS ||
    failureCode === "MAYBE_SENT" ||
    failureCode === "INVALID_EMAIL";
  await prisma.deliveryQueueItem.update({
    where: { id: item.id },
    data: {
      status: giveUp ? DeliveryQueueItemStatus.FAILED : DeliveryQueueItemStatus.PENDING,
      lastError: `${failureCode}:${sendResult.errorMessage || "Send failed"}`,
      provider: sendResult.provider,
    },
  });
  if (failureCode === "RATE_LIMITED") await sleep(1000);
}

async function processQueueEvent(queueEventId: string, deadline: number) {
  const startedAt = await claimQueueEvent(queueEventId);
  if (!startedAt) return false;

  await failInterruptedItems(queueEventId);

  const queueEvent = await prisma.deliveryQueueEvent.findUnique({
    where: { id: queueEventId },
    include: { event: { select: { id: true, title: true, userId: true } } },
  });
  if (!queueEvent) return false;

  const dueAt = queueEvent.scheduledFor ?? queueEvent.enqueuedAt;
  const isFirstRun = queueEvent.attemptCount === 1;
  if (isFirstRun && startedAt.getTime() - dueAt.getTime() > MAX_START_DELAY_MS) {
    await prisma.deliveryQueueItem.updateMany({
      where: { queueEventId, status: DeliveryQueueItemStatus.PENDING },
      data: {
        status: DeliveryQueueItemStatus.FAILED,
        lastError: "EXPIRED:Waited too long to be sent, send it again if it is still wanted",
      },
    });
  }

  while (Date.now() < deadline) {
    const item = await findNextQueueItem(queueEventId);
    if (!item) break;
    try {
      await deliverQueueItem(queueEvent, item);
    } catch (error) {
      // The result could not be saved. The item stays in flight and is failed below.
      console.error("[delivery/queue] could not record result", {
        queueEventId,
        itemId: item.id,
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }
  await failInterruptedItems(queueEventId);

  const pendingCount = await prisma.deliveryQueueItem.count({
    where: { queueEventId, status: DeliveryQueueItemStatus.PENDING },
  });
  const failedCount = await prisma.deliveryQueueItem.count({
    where: { queueEventId, status: DeliveryQueueItemStatus.FAILED },
  });

  // Out of time with people left: hand the batch back for the next run.
  await prisma.deliveryQueueEvent.updateMany({
    where: { id: queueEventId, status: DeliveryQueueEventStatus.RUNNING, startedAt },
    data:
      pendingCount > 0
        ? { status: DeliveryQueueEventStatus.PENDING }
        : {
            status:
              failedCount > 0
                ? DeliveryQueueEventStatus.FAILED
                : DeliveryQueueEventStatus.COMPLETED,
            completedAt: now(),
            nextRetryAt: null,
          },
  });
  return true;
}

export async function processQueueTick(input?: QueueTickInput) {
  const maxEvents = input?.maxEventsPerTick ?? DEFAULT_MAX_EVENTS_PER_TICK;
  const deadline = Date.now() + (input?.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
  const picked = await pickNextQueueEvents(maxEvents);

  let processedEvents = 0;
  for (const queueEvent of picked) {
    if (Date.now() >= deadline) break;
    try {
      if (await processQueueEvent(queueEvent.id, deadline)) processedEvents += 1;
    } catch (error) {
      // One broken batch must not hold up the others. It is retried once stale.
      console.error("[delivery/queue] batch failed", {
        queueEventId: queueEvent.id,
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  return { processedEvents };
}
