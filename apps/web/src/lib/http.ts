import { EngramError } from "@engram/core";
import { NextResponse } from "next/server";
import { ZodError } from "zod";

export function jsonOk<T>(body: T, status = 200): NextResponse {
  return NextResponse.json(body, { status });
}

export function jsonError(err: unknown): NextResponse {
  if (err instanceof EngramError) {
    const detail = err.causeDetail as
      | { headers?: Record<string, string>; [key: string]: unknown }
      | undefined;
    const headers =
      detail && typeof detail === "object" && detail.headers
        ? detail.headers
        : undefined;
    let details: Record<string, unknown> | undefined;
    if (detail && typeof detail === "object") {
      const { headers: _headers, ...rest } = detail;
      if (Object.keys(rest).length > 0) {
        details = rest;
      }
    }
    return NextResponse.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(details ? { details } : {}),
        },
      },
      headers ? { status: err.status, headers } : { status: err.status },
    );
  }
  if (err instanceof ZodError) {
    return NextResponse.json(
      {
        error: {
          code: "validation_error",
          message: err.issues[0]?.message ?? "Invalid request",
          issues: err.issues,
        },
      },
      { status: 400 },
    );
  }
  console.error("unhandled api error", err);
  return NextResponse.json(
    { error: { code: "internal", message: "Internal server error" } },
    { status: 500 },
  );
}
