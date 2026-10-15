import type { Metadata } from "next";
import "@fontsource/montserrat/latin-400.css";
import "@fontsource/montserrat/latin-500.css";
import "@fontsource/montserrat/latin-600.css";
import "@fontsource/montserrat/latin-700.css";
import "@fontsource/montserrat/latin-ext-400.css";
import "@fontsource/montserrat/latin-ext-500.css";
import "@fontsource/montserrat/latin-ext-600.css";
import "@fontsource/montserrat/latin-ext-700.css";
import "./globals.css";
import "@/components/dashboard-presentation.css";
import "@/components/archive-recording.css";

export const metadata: Metadata = {
  title: "Davut — Kontrol Merkezi",
  description: "Türkçe konuşan yapay zekâ asistanınız Davut ile canlı görüşmeler için yerel kontrol paneli.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="tr"><body>{children}</body></html>;
}
