import { NextResponse } from "next/server";
import { z } from "zod";
import { logLinkedInTouch, ownerForIngestToken } from "@/lib/linkedin";

// POST /api/linkedin — ingest a LinkedIn touch from the passive-capture extension.
// Authenticated by a per-user ingest token (bearer), NOT a session, since it's
// called from the extension. Journals only; never sends or scrapes.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type",
};

const schema = z.object({
  direction: z.enum(["sent", "received"]),
  text: z.string().trim().min(1).max(8000),
  name: z.string().max(200).nullish(),
  linkedinUrl: z.string().url().max(500).nullish(),
  company: z.string().max(200).nullish(),
  roleTitle: z.string().max(200).nullish(),
  externalId: z.string().max(200).nullish(),
});

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const token = bearer(req);
    const ownerId = token ? await ownerForIngestToken(token) : null;
    if (!ownerId) return NextResponse.json({ error: "unauthenticated" }, { status: 401, headers: CORS });

    const input = schema.parse(await req.json());
    const result = await logLinkedInTouch(ownerId, input);
    return NextResponse.json({ ok: true, ...result }, { headers: CORS });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: "invalid", issues: err.issues }, { status: 400, headers: CORS });
    }
    console.error("linkedin ingest error:", err);
    return NextResponse.json({ error: "server_error" }, { status: 500, headers: CORS });
  }
}
