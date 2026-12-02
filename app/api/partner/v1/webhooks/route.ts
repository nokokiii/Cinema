// POST /api/partner/v1/webhooks - Etap V Karta B: registers { url } for the partner's events.
// Returns 201 { webhookId, secret }; the secret signs X-Signature and is shown only once.
import { NextResponse } from "next/server";
import { partnerError, readJsonBody } from "@/app/lib/partner-auth";
import { withPartner } from "@/app/lib/partner-route";
import { registerWebhook, validateWebhookUrl } from "@/app/lib/partner-webhooks";

export async function POST(request: Request) {
  return withPartner(request, "Failed to register webhook", async (partner) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;

    const body = parsed.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return partnerError(400, "validation_error", "Request body must be a JSON object");
    }
    const unknownFields = Object.keys(body).filter((key) => key !== "url");
    if (unknownFields.length > 0) {
      return partnerError(400, "validation_error", `Unknown fields: ${unknownFields.join(", ")}`);
    }

    const url = (body as { url?: unknown }).url;
    const urlError = await validateWebhookUrl(url);
    if (urlError) return partnerError(400, "validation_error", urlError);

    const result = await registerWebhook(partner.id, url as string);
    return NextResponse.json(result, { status: 201 });
  });
}
