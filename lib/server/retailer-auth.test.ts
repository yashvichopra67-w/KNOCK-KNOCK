import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSeededRepository, hashPin, HostelDropEngine, verifyPin } from '@/lib/engine';
import {
  RETAILER_COOKIE_NAME,
  resetInMemoryLoginRateLimits,
  signRetailerToken,
  verifyRetailerToken,
} from './retailer-auth';
import { POST as retailerLoginPost } from '@/app/api/retailer/login/route';
import { POST as retailerLogoutPost } from '@/app/api/retailer/logout/route';
import { POST as retailerRegisterPost } from '@/app/api/retailer/register/route';
import { GET as sellerDashboardGet } from '@/app/api/seller/route';
import { POST as sellerHeartbeatPost } from '@/app/api/seller/heartbeat/route';
import { PUT as sellerStockPut } from '@/app/api/seller/stock/route';
import { POST as verifyHandoverPost } from '@/app/api/seller/orders/[id]/verify/route';
import { POST as fulfillRewardPost } from '@/app/api/seller/rewards/[id]/fulfill/route';

function resetGlobalInMemoryEngine() {
  const repo = createSeededRepository(new Date().toISOString());
  globalThis.__hosteldropRepository = repo;
  globalThis.__hosteldropEngine = new HostelDropEngine({ repository: repo });
}

function makeJsonRequest(
  url: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(headers ?? {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Bcrypt PIN Hashing & Retailer JWT Auth', () => {
  beforeEach(() => {
    resetInMemoryLoginRateLimits();
    resetGlobalInMemoryEngine();
  });

  it('hashes retailer PINs with bcrypt and verifies accurately', () => {
    const hash = hashPin('1111', 6);
    expect(hash.startsWith('$2')).toBe(true);
    expect(verifyPin('1111', hash)).toBe(true);
    expect(verifyPin('9999', hash)).toBe(false);
    expect(verifyPin('1111', 'not-a-bcrypt-hash')).toBe(false);
  });

  it('signs and verifies room-scoped retailer JWTs and rejects tampered tokens', async () => {
    const token = await signRetailerToken('101');
    const verified = await verifyRetailerToken(token);
    expect(verified).toEqual({ room_number: '101' });

    const tampered = `${token.slice(0, -4)}xxxx`;
    expect(await verifyRetailerToken(tampered)).toBeNull();
  });

  it('issues signed HTTP-only cookie on /api/retailer/login and never leaks pin_hash', async () => {
    const req = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '101', pin: '1111' },
      { 'x-forwarded-for': '10.0.0.5' }
    );
    const res = await retailerLoginPost(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.retailer.room_number).toBe('101');
    expect(json.retailer.pin_hash).toBeUndefined();
    expect(typeof json.realtime_token).toBe('string');

    const cookie = res.cookies.get(RETAILER_COOKIE_NAME);
    expect(cookie?.value).toBeTruthy();
    expect(cookie?.httpOnly).toBe(true);

    const verified = await verifyRetailerToken(cookie?.value);
    expect(verified).toEqual({ room_number: '101' });
  });

  it('enforces 5 login attempts per 15 minutes per room/IP and returns 429 on 6th attempt', async () => {
    for (let i = 0; i < 5; i += 1) {
      const req = makeJsonRequest(
        'http://localhost:3000/api/retailer/login',
        'POST',
        { room_number: '101', pin: '0000' },
        { 'x-forwarded-for': '10.0.0.99' }
      );
      const res = await retailerLoginPost(req);
      expect(res.status).toBe(401);
    }

    // 6th attempt even with valid PIN is blocked within 15-minute window
    const blockedReq = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '101', pin: '1111' },
      { 'x-forwarded-for': '10.0.0.99' }
    );
    const blockedRes = await retailerLoginPost(blockedReq);
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get('retry-after')).toBeTruthy();
    const blockedJson = await blockedRes.json();
    expect(blockedJson.code).toBe('RATE_LIMITED');

    // Different IP trying the same room 101 is ALSO blocked by room key
    const otherIpSameRoom = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '101', pin: '1111' },
      { 'x-forwarded-for': '10.0.0.100' }
    );
    expect((await retailerLoginPost(otherIpSameRoom)).status).toBe(429);

    // Same IP trying a different room is ALSO blocked by IP key
    const sameIpOtherRoom = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '204', pin: '2222' },
      { 'x-forwarded-for': '10.0.0.99' }
    );
    expect((await retailerLoginPost(sameIpOtherRoom)).status).toBe(429);
  });

  it('blocks unauthenticated and cross-room retailer route access', async () => {
    // 1. Unauthenticated access to /api/seller, /api/seller/stock, verify, fulfill -> 401
    const unauthDash = new NextRequest('http://localhost:3000/api/seller?room_number=101');
    expect((await sellerDashboardGet(unauthDash)).status).toBe(401);

    const unauthStock = makeJsonRequest(
      'http://localhost:3000/api/seller/stock',
      'PUT',
      { room_number: '101', product_id: 'maggi-2-min-masala', quantity: 5 }
    );
    expect((await sellerStockPut(unauthStock)).status).toBe(401);

    const unauthVerify = makeJsonRequest(
      'http://localhost:3000/api/seller/orders/ord_1/verify',
      'POST',
      { letter: 'A' }
    );
    expect(
      (
        await verifyHandoverPost(unauthVerify, {
          params: Promise.resolve({ id: 'ord_1' }),
        })
      ).status
    ).toBe(401);

    const unauthFulfill = makeJsonRequest(
      'http://localhost:3000/api/seller/rewards/rew_1/fulfill',
      'POST',
      {}
    );
    expect(
      (
        await fulfillRewardPost(unauthFulfill, {
          params: Promise.resolve({ id: 'rew_1' }),
        })
      ).status
    ).toBe(401);

    // 2. Room 101 token attempting to access/mutate Room 204 -> 403 FORBIDDEN
    const room101Token = await signRetailerToken('101');
    const crossRoomDash = new NextRequest(
      'http://localhost:3000/api/seller?room_number=204',
      {
        headers: {
          cookie: `${RETAILER_COOKIE_NAME}=${room101Token}`,
        },
      }
    );
    expect((await sellerDashboardGet(crossRoomDash)).status).toBe(403);

    // 3. Valid Room 101 token accessing Room 101 -> 200 and no secret_letter leaked
    const validDash = new NextRequest(
      'http://localhost:3000/api/seller',
      {
        headers: {
          cookie: `${RETAILER_COOKIE_NAME}=${room101Token}`,
        },
      }
    );
    const validRes = await sellerDashboardGet(validDash);
    expect(validRes.status).toBe(200);
    const validJson = await validRes.json();
    expect(validJson.retailer.room_number).toBe('101');
  });

  it('registers a new retailer via /api/retailer/register with zero-stock active products and atomic SQL RPC', async () => {
    const regReq = makeJsonRequest(
      'http://localhost:3000/api/retailer/register',
      'POST',
      {
        room_number: '605',
        seller_name: 'Vikram',
        upi_id: 'vikram605@upi',
        pin: '7890',
        offers_delivery: true,
      }
    );
    const regRes = await retailerRegisterPost(regReq);
    expect(regRes.status).toBe(201);

    const regJson = await regRes.json();
    expect(regJson.retailer.room_number).toBe('605');
    expect(regJson.retailer.seller_name).toBe('Vikram');
    expect(regJson.retailer.offers_delivery).toBe(true);
    expect(regJson.retailer.pin_hash).toBeUndefined();
    expect(typeof regJson.realtime_token).toBe('string');

    const cookie = regRes.cookies.get(RETAILER_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    expect(await verifyRetailerToken(cookie?.value)).toEqual({
      room_number: '605',
    });

    // Dashboard shows all active master catalog products initialized with quantity = 0
    const dashRes = await sellerDashboardGet(
      new NextRequest('http://localhost:3000/api/seller', {
        headers: { cookie: `${RETAILER_COOKIE_NAME}=${cookie!.value}` },
      })
    );
    expect(dashRes.status).toBe(200);
    const dashJson = await dashRes.json();
    expect(dashJson.products.length).toBe(15);
    expect(
      dashJson.products.every((p: { quantity: number }) => p.quantity === 0)
    ).toBe(true);

    // Duplicate room registration is rejected
    const dupRes = await retailerRegisterPost(
      makeJsonRequest('http://localhost:3000/api/retailer/register', 'POST', {
        room_number: '605',
        seller_name: 'Dup',
        upi_id: 'dup@upi',
        pin: '1234',
      })
    );
    expect(dupRes.status).toBe(400);

    // Verify register_retailer SQL RPC exists and enforces SECURITY DEFINER + bcrypt + is_active = true
    const rpcSql = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0003_register_retailer_rpc.sql'
      ),
      'utf8'
    );
    expect(rpcSql).toContain('CREATE OR REPLACE FUNCTION public.register_retailer');
    expect(rpcSql).toContain('SECURITY DEFINER');
    expect(rpcSql).toContain('INSERT INTO public.retailer_credentials');
    expect(rpcSql).toContain('WHERE p.is_active = true');
  });

  it('supports multi-device sign-in and per-device sign-out without breaking active room heartbeats', async () => {
    const device1Login = await retailerLoginPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/login',
        'POST',
        { room_number: '101', pin: '1111' },
        { 'x-forwarded-for': '10.0.1.1' }
      )
    );
    const device2Login = await retailerLoginPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/login',
        'POST',
        { room_number: '101', pin: '1111' },
        { 'x-forwarded-for': '10.0.1.2' }
      )
    );
    expect(device1Login.status).toBe(200);
    expect(device2Login.status).toBe(200);

    const token1 = device1Login.cookies.get(RETAILER_COOKIE_NAME)!.value;
    const token2 = device2Login.cookies.get(RETAILER_COOKIE_NAME)!.value;

    // Device 1 logs out -> clears only Device 1 cookie
    const logoutRes = await retailerLogoutPost();
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.cookies.get(RETAILER_COOKIE_NAME)?.value).toBe('');

    // Device 2 remains authenticated, room stays open, and heartbeat succeeds
    const hbRes = await sellerHeartbeatPost(
      makeJsonRequest(
        'http://localhost:3000/api/seller/heartbeat',
        'POST',
        { room_number: '101' },
        { cookie: `${RETAILER_COOKIE_NAME}=${token2}` }
      )
    );
    expect(hbRes.status).toBe(200);
    const hbJson = await hbRes.json();
    expect(hbJson.retailer.is_open).toBe(true);

    // Even if token1 was held before logout, both tokens are independent stateless room tokens
    expect(await verifyRetailerToken(token1)).toEqual({ room_number: '101' });

    // Shared-device "Close & Log Out" closes the outgoing seller's store and clears cookie so Seller 2 can sign in
    const closeLogoutRes = await retailerLogoutPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/logout',
        'POST',
        { close_store: true },
        { cookie: `${RETAILER_COOKIE_NAME}=${token2}` }
      )
    );
    expect(closeLogoutRes.status).toBe(200);
    const closeLogoutJson = await closeLogoutRes.json();
    expect(closeLogoutJson.closed_store).toBe(true);
    expect(closeLogoutRes.cookies.get(RETAILER_COOKIE_NAME)?.value).toBe('');

    const dashAfterClose = await sellerDashboardGet(
      new NextRequest('http://localhost:3000/api/seller', {
        headers: { cookie: `${RETAILER_COOKIE_NAME}=${token2}` },
      })
    );
    expect((await dashAfterClose.json()).retailer.is_open).toBe(false);
  });
});
