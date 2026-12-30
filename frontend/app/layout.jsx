import "../styles/globals.css";
import AppProvider from "@/components/AppProvider";
import Shell from "@/components/Header";
import RateLimitNotice from "@/components/RateLimitNotice";

export const metadata = {
  title: { default: "Service Desk", template: "%s · Service Desk" },
  description: "Resolve SAP SuccessFactors tickets with local Qwen through Ollama. Inspect similar cases, cited steps and the draft reply.",
  icons: { icon: "/favicon.ico" },
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        <AppProvider>
          <RateLimitNotice />
          <Shell>{children}</Shell>
        </AppProvider>
      </body>
    </html>
  );
}
