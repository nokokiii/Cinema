// DELETE /api/partner/v1/webhooks/:id - disable a webhook (Etap V). 200 { webhookId, active: false }.
// Undelivered events for it are cancelled. Another partner's webhook is 404 webhook_not_found.
import { NextResponse } from "next/server";
import { withPartner } from "@/app/lib/partner/http";
import { deactivateWebhook } from "@/app/lib/partner/webhooks";

export const DELETE = withPartner<{ id: string }>(async ({ partnerId, params }) =>
  NextResponse.json(await deactivateWebhook(partnerId, params.id))
);
