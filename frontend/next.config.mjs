// Next.js frontend, served by ../backend/server.js (one port: pages here, /api/* and /fallback/* there).
// The app imports the server's own triage engine and relevance gate from the project root,
// so the root is the build root.
import path from "node:path";
import os from "node:os";

const root = path.resolve(import.meta.dirname, "..");
// Development mode only trusts "localhost" by default: also allow 127.0.0.1 and this PC's network
// addresses, so pages opened that way (or by colleagues on the LAN) still hydrate and hot-reload.
const addresses = Object.values(os.networkInterfaces()).flat().filter(Boolean).map(a => a.address).filter(a => !a.includes(":"));

export default {
  turbopack: { root },
  outputFileTracingRoot: root,
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  allowedDevOrigins: [...new Set(["127.0.0.1", ...addresses])],
};
