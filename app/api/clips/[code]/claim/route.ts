import { getStore } from "@/lib/store";
import { fail, json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ code: string }> };

/** First-receiver claim. Body may carry a previous claimToken for retry. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const body = await req.json().catch(() => ({}));
    const token = typeof body?.claimToken === "string" ? body.claimToken : null;
    return json(await getStore().claim((await params).code, token));
  } catch (e) {
    return fail(e);
  }
}
