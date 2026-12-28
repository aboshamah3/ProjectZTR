import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { HOME_PATH } from '@/config/home';

/** Paths core owns. In production Caddy routes them to core before they reach this server. */
const CORE_PATH = /^\/(api|mcp|\.well-known|f|u|s|in)(\/|$)/;

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // `/` has no page of its own: on to the home page, with whatever query it came with.
  if (pathname === '/') return NextResponse.redirect(new URL(`${HOME_PATH}${search}`, request.nextUrl));

  // Dev only: without Caddy, proxy core's paths to ZTR_CORE_URL when it is set.
  const coreUrl = process.env.ZTR_CORE_URL;
  if (coreUrl && CORE_PATH.test(pathname)) {
    return NextResponse.rewrite(new URL(`${pathname}${search}`, coreUrl));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
