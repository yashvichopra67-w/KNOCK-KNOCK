import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import {
  RETAILER_COOKIE_NAME,
  requireAuthenticatedRetailerRoom,
} from '@/lib/server/retailer-auth';

export async function POST(req?: NextRequest) {
  let closedStore = false;

  if (req) {
    try {
      const text = await req.text();
      if (text) {
        const body = JSON.parse(text) as { close_store?: unknown };
        if (body.close_store === true) {
          const roomNumber = await requireAuthenticatedRetailerRoom(req);
          await getEngine().updateRetailerSettings(roomNumber, {
            is_open: false,
          });
          closedStore = true;
        }
      }
    } catch {
      // Always proceed to clear this device's session cookie cleanly.
    }
  }

  const res = NextResponse.json({
    authenticated: false,
    closed_store: closedStore,
  });
  res.cookies.set(RETAILER_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  });
  return res;
}
