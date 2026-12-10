import { NextRequest, NextResponse } from 'next/server';
import {
  ADMIN_COOKIE_NAME,
  computeAdminSessionToken,
  isAdminKeyConfigured,
  verifyAdminAccessKey,
} from '@/lib/server/admin-auth';

function isHttpsRequest(req: NextRequest): boolean {
  return (
    req.nextUrl.protocol === 'https:' ||
    req.headers.get('x-forwarded-proto') === 'https'
  );
}

export async function POST(req: NextRequest) {
  if (!isAdminKeyConfigured()) {
    return NextResponse.json(
      {
        error:
          'ADMIN_ACCESS_KEY is not configured on the server. Set ADMIN_ACCESS_KEY in .env.local or your server environment.',
        code: 'ADMIN_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }

  let body: { access_key?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON payload.' },
      { status: 400 }
    );
  }

  const candidate = String(body.access_key ?? '').trim();
  if (!verifyAdminAccessKey(candidate)) {
    return NextResponse.json(
      { error: 'Invalid admin access key.' },
      { status: 401 }
    );
  }

  const token = computeAdminSessionToken(process.env.ADMIN_ACCESS_KEY!.trim());
  const res = NextResponse.json({ authenticated: true });
  res.cookies.set(ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
    maxAge: 60 * 60 * 12,
  });
  return res;
}

export async function DELETE(req: NextRequest) {
  const res = NextResponse.json({ authenticated: false });
  res.cookies.set(ADMIN_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttpsRequest(req),
    path: '/',
    maxAge: 0,
  });
  return res;
}
