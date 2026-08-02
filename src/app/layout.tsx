import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "slid",
  description: "A kanban ledger for personal-scale client outreach.",
  // No `icons` block on purpose. app/favicon.ico, app/icon.png and
  // app/apple-icon.png are App Router file conventions: Next serves them and
  // injects the <link> tags itself, and they SHADOW anything of the same name in
  // public/. Declaring both is what let a logo change land in public/ and never
  // reach a single browser.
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

