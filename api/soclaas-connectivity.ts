import type { VercelRequest, VercelResponse } from "@vercel/node";
import { probeSoclaasConnectivity } from "../src/soclaas/connectivity.js";

// A fixed-target, credential-free preview diagnostic. It stays closed in
// production and never imports runtime Settings or accesses the database.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (process.env.VERCEL_ENV !== "preview") return res.status(404).end();
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end();
  }
  return res.status(200).json({
    environment: "preview",
    region: process.env.VERCEL_REGION ?? null,
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    ...(await probeSoclaasConnectivity()),
  });
}
