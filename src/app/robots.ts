import type { MetadataRoute } from "next";
import { getSiteUrl } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/admin/",
        "/dashboard/",
        "/templates/",
        "/events/",
        "/participants/",
        "/create/",
        "/send-emails/",
        "/download/",
      ],
      crawlDelay: 10,
    },
    sitemap: `${getSiteUrl()}/sitemap.xml`,
  };
}
