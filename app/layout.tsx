import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Online Clipboard — encrypted, self-destructing, no server storage",
  description:
    "Paste up to 2,000,000 characters, get a 6-digit code, and send it peer-to-peer with end-to-end encryption. Nothing is stored on a server. Auto-deletes in 5 minutes.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
