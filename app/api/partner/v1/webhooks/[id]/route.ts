// DELETE /api/partner/v1/webhooks/:id - Etap V Karta B: stops sending events to that URL.
import { NextResponse } from "next/server";
import { partnerError } from "@/app/lib/partner-auth";
import { withPartner } from "@/app/lib/partner-route";
import { disableWebhook, WEBHOOK_ID_PATTERN } from "@/app/lib/partner-webhooks";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withPartner(request, "Failed to disable webhook", async (partner) => {
    const { id } = await params;
    if (!WEBHOOK_ID_PATTERN.test(id)) return partnerError(400, "validation_error", "Invalid webhook id format");
    await disableWebhook(partner.id, id);
    return NextResponse.json({ webhookId: id, active: false });
  });
}
