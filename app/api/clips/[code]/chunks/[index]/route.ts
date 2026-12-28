import { getStore } from "@/lib/store";
import { fail, json, NO_STORE } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ code: string; index: string }> };

/** Upload one ciphertext chunk (raw binary, 256 KB max — under body limits). */
export async function PUT(req: Request, { params }: Ctx) {
  try {
    const { code, index } = await params;
    const data = new Uint8Array(await req.arrayBuffer());
    return json(await getStore().putChunk(code, Number(index), data));
  } catch (e) {
    return fail(e);
  }
}

/** Download one ciphertext chunk. Requires the claim token header. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { code, index } = await params;
    const chunk = await getStore().getChunk(code, Number(index), req.headers.get("x-claim-token"));
    return new Response(chunk as BodyInit, {
      headers: { ...NO_STORE, "Content-Type": "application/octet-stream" },
    });
  } catch (e) {
    return fail(e);
  }
}
