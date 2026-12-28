import { getStore } from "@/lib/store";
import { fail, json } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Create a clip slot for ciphertext chunks. 409 on code collision. */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "Invalid JSON body." }, 400);
    const meta = await getStore().create(body);
    return json(meta, 201);
  } catch (e) {
    return fail(e);
  }
}
