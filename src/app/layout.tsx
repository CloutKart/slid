import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "slid",
  description: "A kanban ledger for personal-scale client outreach.",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.png", type: "image/png" },
    ],
    shortcut: "/favicon.ico",
    apple: "/apple-touch-icon.png",
  },
  // iOS ignores the manifest's display mode; this is what makes an installed
  // slid open without Safari's chrome.
  appleWebApp: { capable: true, title: "slid", statusBarStyle: "black-translucent" },
};

export const viewport: Viewport = {
  // `cover` is what lets the layout reach under the notch and home indicator —
  // without it every env(safe-area-inset-*) in the stylesheet resolves to 0.
  viewportFit: "cover",
  themeColor: "#070606",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

