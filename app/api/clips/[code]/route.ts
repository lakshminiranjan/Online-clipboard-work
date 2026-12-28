import { getStore } from "@/lib/store";
import { fail, json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ code: string }> };

/** Clip metadata (salt, sizes, expiry, claimed/downloaded). Does not claim. */
export async function GET(_req: Request, { params }: Ctx) {
  try {
    return json(await getStore().meta((await params).code));
  } catch (e) {
    return fail(e);
  }
}

/** Delete the clip completely, right now. */
export async function DELETE(_req: Request, { params }: Ctx) {
  try {
    const deleted = await getStore().delete((await params).code);
    return json({ deleted });
  } catch (e) {
    return fail(e);
  }
}
