import { NextResponse } from "next/server";
import { getTradingApiLoadStatus } from "@/lib/dashboard/tradingQueue";

export async function GET() {
  return NextResponse.json(await getTradingApiLoadStatus(), { status: 200 });
}
