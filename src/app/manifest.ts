import type { MetadataRoute } from "next";

/**
 * Makes slid installable — an icon on the home screen that opens without
 * browser chrome.
 *
 * This matters more than it looks: slid already sends push notifications
 * through public/sw.js, and until now a tapped notification had nowhere to open
 * except a browser tab. An installed app is where those belong.
 *
 * Colours are the `--canvas` token from globals.css. They must stay in step:
 * the browser paints the splash and status bar from here, before any CSS loads,
 * so a mismatch shows as a flash of the wrong background on every launch.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "slid",
    short_name: "slid",
    description: "A kanban ledger for personal-scale client outreach.",
    start_url: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#070606",
    theme_color: "#070606",
    icons: [
      { src: "/icon.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      // Android crops any icon to its own mask; this one keeps the wordmark
      // inside the safe zone so the crop never clips it.
      { src: "/icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
