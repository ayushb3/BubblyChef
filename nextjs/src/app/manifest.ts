import type { MetadataRoute } from "next";
import { pwaColors } from "@/lib/design-tokens";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "BubblyChef",
    short_name: "BubblyChef",
    description: "Your kawaii pantry & recipe assistant",
    // A stable id, so a later start_url change doesn't install a second app.
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: pwaColors.backgroundColor,
    theme_color: pwaColors.themeColor,
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-maskable-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "maskable",
      },
      {
        src: "/icons/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    // Web Share Target (Kitchen Answers PRD, "Import"): once installed on
    // Android, "BubblyChef" shows in TikTok's and Instagram's share sheets.
    // GET, so sharing is a plain navigation to /share?title=&text=&url= that
    // components/share/ShareImport.tsx handles; the service worker isn't involved.
    share_target: {
      action: "/share",
      method: "GET",
      params: {
        title: "title",
        text: "text",
        url: "url",
      },
    },
  };
}
