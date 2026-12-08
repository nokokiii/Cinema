// POST /api/partner/v1/webhooks - register a URL for ticket.purchased / reservation.expired
// events (Etap V). 201 { webhookId, secret }; the secret is shown only here, keep it safe.
import { NextResponse } from "next/server";
import { PartnerError } from "@/app/lib/partner/errors";
import { readJsonBody, withPartner } from "@/app/lib/partner/http";
import { registerWebhook } from "@/app/lib/partner/webhooks";

export const POST = withPartner(async ({ request, partnerId }) => {
  const body = await readJsonBody(request);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PartnerError(400, "validation_error", "Request body must be a JSON object");
  }
  const unknown = Object.keys(body).filter((key) => key !== "url");
  if (unknown.length > 0) throw new PartnerError(400, "validation_error", `Unknown fields: ${unknown.join(", ")}`);
  const { url } = body as { url?: unknown };
  if (typeof url !== "string" || url.trim() === "") {
    throw new PartnerError(400, "validation_error", "url is required and must be a string");
  }

  return NextResponse.json(await registerWebhook(partnerId, url.trim()), { status: 201 });
});
