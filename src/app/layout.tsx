import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "slid",
  description: "A kanban ledger for personal-scale client outreach.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
