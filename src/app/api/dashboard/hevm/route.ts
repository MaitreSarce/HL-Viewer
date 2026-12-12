import { NextRequest, NextResponse } from "next/server";
import { fetchHevmStatsFromApi } from "@/lib/dashboard/hevm";
import { isEvmAddress, normalizeAddress } from "@/lib/dashboard/shared";
import { HevmHistoryUnavailableError } from "@/lib/hevm/service";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 250;

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const addressRaw = searchParams.get("address") ?? "";
  const address = normalizeAddress(addressRaw);

  if (!isEvmAddress(address)) {
    return NextResponse.json({ error: "Invalid EVM wallet address." }, { status: 400 });
  }

  try {
    const result = await fetchHevmStatsFromApi(address);
    return NextResponse.json(result, {
      status: 200,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        Pragma: "no-cache",
        Expires: "0",
      },
    });
  } catch (error) {
    const unavailable = error instanceof HevmHistoryUnavailableError;
    const code = unavailable ? "HEVM_HISTORY_UNAVAILABLE" : "HEVM_INTERNAL_ERROR";
    console.warn("[hevm-dashboard]", code);
    return NextResponse.json(
      {
        code,
        error: unavailable
          ? error.message
          : "Unable to load HyperEVM stats. Trading and Unit Bridge are unaffected by this error.",
      },
      {
        status: unavailable ? 503 : 500,
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          Pragma: "no-cache",
          Expires: "0",
        },
      }
    );
  }
}
