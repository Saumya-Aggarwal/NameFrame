import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

const isPublicRoute = createRouteMatcher([
  "/",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/contact(.*)",
  "/pricing(.*)",
  "/verify(.*)",
  "/api/verify(.*)",
  "/api/webhooks/clerk",
  "/robots.txt",
  "/sitemap.xml",
  // Called by Vercel's scheduler, not a signed-in user. The route checks CRON_SECRET itself.
  "/api/cron/delivery/process",
]);

export default clerkMiddleware(async (auth, request) => {
  if (!isPublicRoute(request)) {
    await auth.protect();
  }
});

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(dashboard|templates|events|participants|create)(.*)",
  ],
};
