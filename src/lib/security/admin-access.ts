import crypto from "crypto";

export const ADMIN_ACCESS_COOKIE = "dev_admin_auth";
export const ADMIN_ACCESS_MAX_AGE_SECONDS = 60 * 60 * 6;

function digest(value: string) {
  return crypto.createHash("sha256").update(value).digest();
}

function sign(password: string, userId: string, expiresAt: string) {
  return crypto
    .createHmac("sha256", password)
    .update(`admin-access:${userId}:${expiresAt}`)
    .digest("base64url");
}

export function isAdminPassword(input: unknown) {
  const password = process.env.DEV_PASS;
  if (!password || typeof input !== "string") return false;
  return crypto.timingSafeEqual(digest(input), digest(password));
}

// Signed with DEV_PASS, so changing DEV_PASS ends every open admin session.
export function createAdminAccessToken(userId: string, now = Date.now()) {
  const password = process.env.DEV_PASS;
  if (!password) throw new Error("DEV_PASS is not configured");
  const expiresAt = String(now + ADMIN_ACCESS_MAX_AGE_SECONDS * 1000);
  return `${expiresAt}.${sign(password, userId, expiresAt)}`;
}

export function hasAdminAccess(
  token: string | undefined,
  userId: string,
  now = Date.now()
) {
  const password = process.env.DEV_PASS;
  if (!password || !token) return false;

  const [expiresAt, signature, ...rest] = token.split(".");
  if (!expiresAt || !signature || rest.length > 0) return false;
  if (!/^\d+$/.test(expiresAt) || Number(expiresAt) <= now) return false;

  const expected = sign(password, userId, expiresAt);
  return crypto.timingSafeEqual(digest(signature), digest(expected));
}
