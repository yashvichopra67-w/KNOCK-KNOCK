import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeededRepository, HostelDropEngine } from '@/lib/engine';
import {
  ADMIN_COOKIE_NAME,
  computeAdminSessionToken,
} from './admin-auth';
import { GET as adminGet, POST as adminPost } from '@/app/api/admin/route';
import { POST as adminAuthPost } from '@/app/api/admin/auth/route';
import { POST as adminUploadPost } from '@/app/api/admin/upload/route';
import { POST as adminGenerateImagePost } from '@/app/api/admin/generate-image/route';

function resetGlobalInMemoryEngine() {
  const repo = createSeededRepository(new Date().toISOString());
  globalThis.__hosteldropRepository = repo;
  globalThis.__hosteldropEngine = new HostelDropEngine({ repository: repo });
}

describe('Admin Access, Data Security, Product Upload & Image Generation', () => {
  const origAdminKey = process.env.ADMIN_ACCESS_KEY;
  const origGeminiKey = process.env.GEMINI_API_KEY;
  const origOpenAiKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    resetGlobalInMemoryEngine();
    process.env.ADMIN_ACCESS_KEY = 'test-admin-secret-key';
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (origAdminKey === undefined) delete process.env.ADMIN_ACCESS_KEY;
    else process.env.ADMIN_ACCESS_KEY = origAdminKey;
    if (origGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origGeminiKey;
    if (origOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = origOpenAiKey;
  });

  it('requires ADMIN_ACCESS_KEY across /api/admin, /api/admin/upload, and /api/admin/generate-image and never leaks pin_hash or order_secrets', async () => {
    // 1. Unauthenticated requests return 401
    expect(
      (await adminGet(new NextRequest('http://localhost:3000/api/admin'))).status
    ).toBe(401);
    expect(
      (
        await adminPost(
          new NextRequest('http://localhost:3000/api/admin', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'settle_dues', room_number: '204' }),
          })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await adminGenerateImagePost(
          new NextRequest('http://localhost:3000/api/admin/generate-image', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ product_id: 'maggi-2-min-masala' }),
          })
        )
      ).status
    ).toBe(401);

    // 2. Authenticate via /api/admin/auth
    const authRes = await adminAuthPost(
      new NextRequest('http://localhost:3000/api/admin/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ access_key: 'test-admin-secret-key' }),
      })
    );
    expect(authRes.status).toBe(200);
    const adminCookie = authRes.cookies.get(ADMIN_COOKIE_NAME)?.value;
    expect(adminCookie).toBe(computeAdminSessionToken('test-admin-secret-key'));

    // 3. Place an order so orders exist, then inspect GET /api/admin payload for zero secret leakage
    await globalThis.__hosteldropEngine!.placeOrder({
      device_id: 'dev-admin-sec',
      delivery_type: 'pickup',
      consumer_phone: '9876543210',
      items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
    });

    const dashRes = await adminGet(
      new NextRequest('http://localhost:3000/api/admin', {
        headers: { cookie: `${ADMIN_COOKIE_NAME}=${adminCookie}` },
      })
    );
    expect(dashRes.status).toBe(200);
    const rawText = await dashRes.text();
    expect(rawText).not.toContain('pin_hash');
    expect(rawText).not.toContain('secret_letter');
    expect(rawText).not.toContain('order_secrets');
  });

  it('uploads valid product images and rejects unsupported types', async () => {
    const adminCookie = computeAdminSessionToken('test-admin-secret-key');

    // Unsupported MIME type -> 400
    const badForm = new FormData();
    badForm.append('product_id', 'maggi-2-min-masala');
    badForm.append(
      'file',
      new File(['not an image'], 'malware.txt', { type: 'text/plain' })
    );
    const badRes = await adminUploadPost(
      new NextRequest('http://localhost:3000/api/admin/upload', {
        method: 'POST',
        headers: { cookie: `${ADMIN_COOKIE_NAME}=${adminCookie}` },
        body: badForm,
      })
    );
    expect(badRes.status).toBe(400);

    // Valid PNG upload -> 200 and updates product.image_url
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const okForm = new FormData();
    okForm.append('product_id', 'maggi-2-min-masala');
    okForm.append(
      'file',
      new File([pngBytes], 'maggi.png', { type: 'image/png' })
    );
    const okRes = await adminUploadPost(
      new NextRequest('http://localhost:3000/api/admin/upload', {
        method: 'POST',
        headers: { cookie: `${ADMIN_COOKIE_NAME}=${adminCookie}` },
        body: okForm,
      })
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.product.id).toBe('maggi-2-min-masala');
    expect(okJson.product.image_url).toMatch(/^data:image\/png;base64,/);
  });

  it('generates product images with graceful SVG fallback when no AI key is configured and uses Gemini provider when available', async () => {
    const adminCookie = computeAdminSessionToken('test-admin-secret-key');

    // 1. No API key configured -> graceful SVG fallback
    const fallbackRes = await adminGenerateImagePost(
      new NextRequest('http://localhost:3000/api/admin/generate-image', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${ADMIN_COOKIE_NAME}=${adminCookie}`,
        },
        body: JSON.stringify({
          product_id: 'maggi-2-min-masala',
          prompt: 'Hot steaming masala noodles',
          style: 'pop',
        }),
      })
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = await fallbackRes.json();
    expect(fallbackJson.provider).toBe('fallback-svg');
    expect(fallbackJson.used_fallback).toBe(true);
    expect(fallbackJson.product.image_url).toMatch(/^data:image\/svg\+xml;base64,/);

    // 2. GEMINI_API_KEY configured & provider succeeds -> uses gemini provider
    process.env.GEMINI_API_KEY = 'fake-gemini-key';
    const fakePngBase64 = Buffer.from('fake-png-binary').toString('base64');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            predictions: [
              { bytesBase64Encoded: fakePngBase64, mimeType: 'image/png' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );

    const geminiRes = await adminGenerateImagePost(
      new NextRequest('http://localhost:3000/api/admin/generate-image', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${ADMIN_COOKIE_NAME}=${adminCookie}`,
        },
        body: JSON.stringify({
          product_id: 'lays-classic-salted',
          prompt: 'Crispy salted chips bag',
          style: 'vibrant',
        }),
      })
    );
    expect(geminiRes.status).toBe(200);
    const geminiJson = await geminiRes.json();
    expect(geminiJson.provider).toBe('gemini');
    expect(geminiJson.used_fallback).toBe(false);
    expect(geminiJson.product.image_url).toBe(`data:image/png;base64,${fakePngBase64}`);

    // 3. Provider returns error -> gracefully falls back to SVG without failing request
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Quota exceeded', { status: 429 }))
    );
    const gracefulRes = await adminGenerateImagePost(
      new NextRequest('http://localhost:3000/api/admin/generate-image', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${ADMIN_COOKIE_NAME}=${adminCookie}`,
        },
        body: JSON.stringify({
          product_id: 'sting-energy-250ml',
          prompt: 'Red energy bottle',
          style: 'midnight',
        }),
      })
    );
    expect(gracefulRes.status).toBe(200);
    const gracefulJson = await gracefulRes.json();
    expect(gracefulJson.provider).toBe('fallback-svg');
    expect(gracefulJson.used_fallback).toBe(true);
  });
});
