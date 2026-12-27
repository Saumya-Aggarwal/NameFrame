import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { auth } from "@clerk/nextjs/server";
import {
  ADMIN_ACCESS_COOKIE,
  ADMIN_ACCESS_MAX_AGE_SECONDS,
  createAdminAccessToken,
  isAdminPassword,
} from "@/lib/security/admin-access";

export async function POST(request: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as { password?: unknown } | null;

  if (!process.env.DEV_PASS) {
    return NextResponse.json({ success: false, error: "DEV_PASS is not configured" }, { status: 500 });
  }

  if (!isAdminPassword(body?.password)) {
    return NextResponse.json({ success: false, error: "Invalid password" }, { status: 401 });
  }

  const cookieStore = await cookies();
  cookieStore.set(ADMIN_ACCESS_COOKIE, createAdminAccessToken(userId), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: ADMIN_ACCESS_MAX_AGE_SECONDS,
  });

  return NextResponse.json({ success: true });
}
