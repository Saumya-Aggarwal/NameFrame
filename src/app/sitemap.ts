import type { MetadataRoute } from "next";
import { getSiteUrl } from "@/lib/site";

// Only pages that visitors can open without signing in.
export default function sitemap(): MetadataRoute.Sitemap {
  const baseUrl = getSiteUrl();
  const lastModified = new Date();

  return [
    { url: `${baseUrl}/`, lastModified, changeFrequency: "monthly", priority: 1.0 },
    { url: `${baseUrl}/pricing`, lastModified, changeFrequency: "monthly", priority: 0.9 },
    { url: `${baseUrl}/contact`, lastModified, changeFrequency: "monthly", priority: 0.8 },
    { url: `${baseUrl}/verify`, lastModified, changeFrequency: "monthly", priority: 0.7 },
  ];
}
