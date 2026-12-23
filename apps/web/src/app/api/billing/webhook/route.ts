import { getBillingAdapter } from "@/lib/extensions";
import { jsonError, jsonOk } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  try {
    const billing = getBillingAdapter();
    if (!billing.enabled) {
      return jsonOk(
        {
          error: {
            code: "billing_disabled",
            message: "Billing webhooks are not enabled in this edition",
          },
        },
        501,
      );
    }

    const rawBody = await req.text();
    const signature = req.headers.get("stripe-signature");
    const event = await billing.verifyAndParseWebhook(rawBody, signature);
    const result = await billing.handleWebhookEvent(event);
    return jsonOk(result);
  } catch (err) {
    return jsonError(err);
  }
}
