import { NextResponse } from 'next/server';

/** `GET /web-health`: liveness of the web server (compose and e2e). */
export async function GET() {
  return NextResponse.json({ status: 'ok' }, { status: 200 });
}
