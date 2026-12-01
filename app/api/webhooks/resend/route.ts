// POST /api/webhooks/resend - Etap IV: email.bounced means a waitlist offer will never
// arrive, so the seat shouldn't wait out its full TTL — skip straight to the next person.
import { NextResponse } from "next/server";
import { verifyResendWebhook } from "@/app/lib/resend-webhook";
import { handleBouncedOfferEmail } from "@/app/lib/waitlist-service";

export async function POST(request: Request) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Resend webhook secret is not configured" },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  const event = verifyResendWebhook(
    rawBody,
    {
      id: request.headers.get("svix-id"),
      timestamp: request.headers.get("svix-timestamp"),
      signature: request.headers.get("svix-signature"),
    },
    secret,
  );

  if (!event) {
    return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
  }

  try {
    if (event.type === "email.bounced") {
      const to = (event.data as { to?: string[] | string }).to;
      const recipient = Array.isArray(to) ? to[0] : to;
      if (recipient) {
        await handleBouncedOfferEmail(recipient);
      }
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error("Failed to process Resend webhook:", error);
    return NextResponse.json(
      { error: "Failed to process Resend webhook" },
      { status: 500 },
    );
  }
}
