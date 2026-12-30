import type { Metadata, Viewport } from "next";
import { AppStarted } from "@/components/StartGuard";
import { lookScript } from "@/lib/look-script";
import { startGuardScript } from "@/lib/start-guard";
import { ServiceWorkerRegister } from "./sw-register";
import "./globals.css";

export const metadata: Metadata = {
  title: "ftown — Remote coding agent orchestration",
  description:
    "Manage coding agents with local-first terminals. Inspect sessions, send mail, and follow durable attention requests across computers.",
  manifest: process.env.NEXT_PUBLIC_SOLO === "1" ? "/manifest.json" : "/workspace/manifest.json",
  icons: {
    icon: "/icon.svg",
    apple: "/icon.svg",
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "ftown",
  },
};

export const viewport: Viewport = {
  themeColor: "#060608",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: lookScript(process.env.FTOWN_UI_BUILD_ID ?? "") }} />
        <script dangerouslySetInnerHTML={{ __html: startGuardScript(process.env.FTOWN_UI_BUILD_ID ?? "") }} />
      </head>
      <body className="antialiased min-h-screen">
        {process.env.NEXT_PUBLIC_SOLO === "1" && <ServiceWorkerRegister />}
        <AppStarted />
        {children}
      </body>
    </html>
  );
}
