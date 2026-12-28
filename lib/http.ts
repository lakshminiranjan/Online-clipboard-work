import { NextResponse } from "next/server";
import { StoreError } from "./store";

export const NO_STORE = { "Cache-Control": "no-store" } as const;

export function json(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: NO_STORE });
}

export function fail(e: unknown): NextResponse {
  if (e instanceof StoreError) return json({ error: e.message }, e.status);
  return json({ error: "Server error. Try again." }, 500);
}
