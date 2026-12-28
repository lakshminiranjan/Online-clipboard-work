import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Online Clipboard — encrypted, self-destructing, 6-digit code",
  description:
    "Paste up to 2,000,000 characters, get a 6-digit code. Text is encrypted in your browser; only encrypted bytes sit in server RAM for max 5 minutes, then auto-delete.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
