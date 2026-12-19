import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSeededRepository, hashPin, HostelDropEngine, verifyPin } from '@/lib/engine';
import {
  ADMIN_COOKIE_NAME,
  computeAdminSessionToken,
} from '@/lib/server/admin-auth';
import {
  setSmsDispatchTestHook,
  type DispatchedSmsRecord,
} from '@/lib/server/sms-provider';
import {
  BUYER_COOKIE_NAME,
  PERMANENT_SESSION_TTL_SECONDS,
  RETAILER_COOKIE_NAME,
  resetInMemoryLoginRateLimits,
  signBuyerToken,
  signRetailerToken,
  verifyBuyerToken,
  verifyRetailerToken,
} from './retailer-auth';
import { GET as adminGet, POST as adminPost } from '@/app/api/admin/route';
import { POST as otpRequestPost } from '@/app/api/auth/otp/request/route';
import { POST as buyerVerifyOtpPost } from '@/app/api/buyer/auth/verify-otp/route';
import { GET as buyerGet } from '@/app/api/buyer/route';
import { GET as catalogGet } from '@/app/api/catalog/route';
import { POST as catalogSameSellerPost } from '@/app/api/catalog/same-seller/route';
import { POST as ordersPost } from '@/app/api/orders/route';
import { POST as orderReceivedPost } from '@/app/api/orders/[id]/received/route';
import { POST as retailerVerifyOtpPost } from '@/app/api/retailer/auth/verify-otp/route';
import { POST as retailerLoginPost } from '@/app/api/retailer/login/route';
import { POST as retailerLogoutPost } from '@/app/api/retailer/logout/route';
import { POST as retailerRegisterPost } from '@/app/api/retailer/register/route';
import {
  GET as retailerRequestGet,
  POST as retailerRequestPost,
} from '@/app/api/retailer/request/route';
import { POST as retailerRoomEntryPost } from '@/app/api/retailer/room-entry/route';
import { POST as retailerSetupPinPost } from '@/app/api/retailer/setup-pin/route';
import { GET as sellerDashboardGet } from '@/app/api/seller/route';
import { POST as sellerHeartbeatPost } from '@/app/api/seller/heartbeat/route';
import { POST as sellerAcceptOrderPost } from '@/app/api/seller/orders/[id]/accept/route';
import { PATCH as sellerSettingsPatch } from '@/app/api/seller/settings/route';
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
  const sentSms: DispatchedSmsRecord[] = [];
  const originalAdminKey = process.env.ADMIN_ACCESS_KEY;

  beforeEach(() => {
    sentSms.length = 0;
    process.env.ADMIN_ACCESS_KEY = 'test-admin-key-sms';
    setSmsDispatchTestHook((record) => {
      sentSms.push(record);
    });
    resetInMemoryLoginRateLimits();
    resetGlobalInMemoryEngine();
  });

  afterEach(() => {
    setSmsDispatchTestHook(undefined);
    if (originalAdminKey === undefined) {
      delete process.env.ADMIN_ACCESS_KEY;
    } else {
      process.env.ADMIN_ACCESS_KEY = originalAdminKey;
    }
  });

  it('hashes retailer PINs with bcrypt and verifies accurately', () => {
    const hash = hashPin('1111', 6);
    expect(hash.startsWith('$2')).toBe(true);
    expect(verifyPin('1111', hash)).toBe(true);
    expect(verifyPin('9999', hash)).toBe(false);
    expect(verifyPin('1111', 'not-a-bcrypt-hash')).toBe(false);
  });

  it('signs and verifies room-scoped retailer JWTs and rejects tampered tokens', async () => {
    const token = await signRetailerToken('101A');
    const verified = await verifyRetailerToken(token);
    expect(verified).toEqual({ room_number: '101A' });

    const tampered = `${token.slice(0, -4)}xxxx`;
    expect(await verifyRetailerToken(tampered)).toBeNull();
  });

  it('issues signed HTTP-only cookie on /api/retailer/login and never leaks pin_hash', async () => {
    const req = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '101A', pin: '1111' },
      { 'x-forwarded-for': '10.0.0.5' }
    );
    const res = await retailerLoginPost(req);
    expect(res.status).toBe(200);

    const json = await res.json();
    expect(json.retailer.room_number).toBe('101A');
    expect(json.retailer.pin_hash).toBeUndefined();
    expect(typeof json.realtime_token).toBe('string');

    const cookie = res.cookies.get(RETAILER_COOKIE_NAME);
    expect(cookie?.value).toBeTruthy();
    expect(cookie?.httpOnly).toBe(true);

    const verified = await verifyRetailerToken(cookie?.value);
    expect(verified?.room_number).toBe('101A');
  });

  it('enforces 5 login attempts per 15 minutes per room/IP and returns 429 on 6th attempt', async () => {
    for (let i = 0; i < 5; i += 1) {
      const req = makeJsonRequest(
        'http://localhost:3000/api/retailer/login',
        'POST',
        { room_number: '101A', pin: '0000' },
        { 'x-forwarded-for': '10.0.0.99' }
      );
      const res = await retailerLoginPost(req);
      expect(res.status).toBe(401);
    }

    // 6th attempt even with valid PIN is blocked within 15-minute window
    const blockedReq = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '101A', pin: '1111' },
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
      { room_number: '101A', pin: '1111' },
      { 'x-forwarded-for': '10.0.0.100' }
    );
    expect((await retailerLoginPost(otherIpSameRoom)).status).toBe(429);

    // Same IP trying a different room is ALSO blocked by IP key
    const sameIpOtherRoom = makeJsonRequest(
      'http://localhost:3000/api/retailer/login',
      'POST',
      { room_number: '204B', pin: '2222' },
      { 'x-forwarded-for': '10.0.0.99' }
    );
    expect((await retailerLoginPost(sameIpOtherRoom)).status).toBe(429);
  });

  it('blocks unauthenticated and cross-room retailer route access', async () => {
    // 1. Unauthenticated access to /api/seller, /api/seller/stock, verify, fulfill -> 401
    const unauthDash = new NextRequest('http://localhost:3000/api/seller?room_number=101A');
    expect((await sellerDashboardGet(unauthDash)).status).toBe(401);

    const unauthStock = makeJsonRequest(
      'http://localhost:3000/api/seller/stock',
      'PUT',
      { room_number: '101A', product_id: 'maggi-2-min-masala', quantity: 5 }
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
    const room101Token = await signRetailerToken('101A');
    const crossRoomDash = new NextRequest(
      'http://localhost:3000/api/seller?room_number=204B',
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
    expect(validJson.retailer.room_number).toBe('101A');
  });

  it('registers a new retailer via SMS OTP with optional name/pin, permanent session cookie, and enforces room uniqueness', async () => {
    const otpReq = makeJsonRequest(
      'http://localhost:3000/api/auth/otp/request',
      'POST',
      {
        role: 'retailer',
        mode: 'register',
        room_number: ' 605b ',
        phone_number: '9876543210',
      }
    );
    const otpRes = await otpRequestPost(otpReq);
    expect(otpRes.status).toBe(200);
    const otpJson = await otpRes.json();
    expect(typeof otpJson.challenge_id).toBe('string');
    expect(otpJson.room_number).toBe('605B');
    expect(otpJson.sms_sent).toBe(true);
    // Plaintext OTP must never be exposed in HTTP response
    expect(otpJson.dev_otp).toBeUndefined();
    expect(otpJson.otp).toBeUndefined();
    expect(sentSms).toHaveLength(1);
    expect(sentSms[0].to).toBe('+919876543210');
    expect(sentSms[0].otp).toMatch(/^\d{6}$/);

    // Registration succeeds even when seller_name and pin are omitted
    const regReq = makeJsonRequest(
      'http://localhost:3000/api/retailer/register',
      'POST',
      {
        room_number: '605b',
        upi_id: 'vikram605@upi',
        phone_number: '9876543210',
        otp: sentSms[0].otp,
        otp_challenge_id: otpJson.challenge_id,
        offers_delivery: true,
      }
    );
    const regRes = await retailerRegisterPost(regReq);
    expect(regRes.status).toBe(201);

    const regJson = await regRes.json();
    expect(regJson.retailer.room_number).toBe('605B');
    expect(regJson.retailer.seller_name).toBe('Room 605B');
    expect(regJson.retailer.phone_number).toBe('+919876543210');
    expect(regJson.retailer.offers_delivery).toBe(true);
    expect(regJson.retailer.pin_hash).toBeUndefined();
    expect(typeof regJson.realtime_token).toBe('string');

    const cookie = regRes.cookies.get(RETAILER_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.maxAge).toBe(PERMANENT_SESSION_TTL_SECONDS);
    expect(await verifyRetailerToken(cookie?.value)).toEqual({
      room_number: '605B',
      phone_number: '+919876543210',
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

    // Case-insensitive duplicate room claim is rejected upfront at OTP request or register with exact error
    const dupOtpRes = await otpRequestPost(
      makeJsonRequest('http://localhost:3000/api/auth/otp/request', 'POST', {
        role: 'retailer',
        mode: 'register',
        room_number: '605B',
        phone_number: '9876543211',
      })
    );
    expect(dupOtpRes.status).toBe(400);
    const dupOtpJson = await dupOtpRes.json();
    expect(dupOtpJson.error).toContain('Room number not available');
    expect(dupOtpJson.error).toContain('Admin (customer service)');

    // Signing in directly with SMS OTP for existing registered room 101 succeeds without PIN
    const signinOtpRes = await otpRequestPost(
      makeJsonRequest('http://localhost:3000/api/auth/otp/request', 'POST', {
        role: 'retailer',
        mode: 'signin',
        room_number: '101A',
        phone_number: '9800000101',
      })
    );
    expect(signinOtpRes.status).toBe(200);
    const signinOtpJson = await signinOtpRes.json();
    expect(sentSms).toHaveLength(2);

    const verifyRetailerOtpRes = await retailerVerifyOtpPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/auth/verify-otp',
        'POST',
        {
          challenge_id: signinOtpJson.challenge_id,
          room_number: '101A',
          phone_number: '9800000101',
          otp: sentSms[1].otp,
        }
      )
    );
    expect(verifyRetailerOtpRes.status).toBe(200);
    const verifyRetailerOtpJson = await verifyRetailerOtpRes.json();
    expect(verifyRetailerOtpJson.authenticated).toBe(true);
    expect(verifyRetailerOtpJson.retailer.room_number).toBe('101A');
    expect(verifyRetailerOtpJson.retailer.phone_number).toBe('+919800000101');

    // Verify register_retailer SQL RPC exists and enforces SECURITY DEFINER + bcrypt + room uniqueness
    const rpcSql = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0004_hosteldrop_v2_updates.sql'
      ),
      'utf8'
    );
    expect(rpcSql).toContain('CREATE OR REPLACE FUNCTION public.register_retailer');
    expect(rpcSql).toContain('SECURITY DEFINER');
    expect(rpcSql).toContain('INSERT INTO public.retailer_credentials');
    expect(rpcSql).toContain('WHERE p.is_active = true');

    const migration0005Sql = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0005_sms_otp_room_identity.sql'
      ),
      'utf8'
    );
    expect(migration0005Sql).toContain('Room number not available');
    expect(migration0005Sql).toContain('CREATE TABLE IF NOT EXISTS public.sms_sender_numbers');
  });

  it('enforces OTP resend cooldown, wrong-attempt limits, buyer room uniqueness, and admin SMS sender switching', async () => {
    // 1. Admin checks and switches active SMS sender number
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;
    const adminRes0 = await adminGet(
      new NextRequest('http://localhost:3000/api/admin', {
        headers: { cookie: adminCookie },
      })
    );
    expect(adminRes0.status).toBe(200);
    const adminJson0 = await adminRes0.json();
    expect(adminJson0.sms_sender_numbers.length).toBeGreaterThanOrEqual(2);

    const addSenderRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'add_sms_sender',
          phone_number: '9998887776',
          label: 'Night Desk Gateway',
          set_active: true,
        },
        { cookie: adminCookie }
      )
    );
    expect(addSenderRes.status).toBe(201);
    const addSenderJson = await addSenderRes.json();
    const addedSender = addSenderJson.sms_sender_numbers.find(
      (s: { phone_number: string }) => s.phone_number === '+919998887776'
    );
    expect(addedSender?.phone_number).toBe('+919998887776');
    expect(addedSender?.is_active).toBe(true);

    // 2. Buyer requests OTP for unique Room 611 -> uses newly switched active sender
    const otpReq = makeJsonRequest(
      'http://localhost:3000/api/auth/otp/request',
      'POST',
      {
        role: 'buyer',
        mode: 'register',
        room_number: ' 611A ',
        phone_number: '9123456789',
      }
    );
    const otpRes = await otpRequestPost(otpReq);
    expect(otpRes.status).toBe(200);
    const otpJson = await otpRes.json();
    expect(otpJson.dev_otp).toBeUndefined();
    expect(otpJson.sender_number).toBe('+919998887776');
    expect(sentSms).toHaveLength(1);
    expect(sentSms[0].from).toBe('+919998887776');

    // Immediate resend hits 60s cooldown (429 RATE_LIMITED)
    const cooldownRes = await otpRequestPost(
      makeJsonRequest('http://localhost:3000/api/auth/otp/request', 'POST', {
        role: 'buyer',
        mode: 'register',
        room_number: '611A',
        phone_number: '9123456789',
      })
    );
    expect(cooldownRes.status).toBe(429);
    const cooldownJson = await cooldownRes.json();
    expect(cooldownJson.code).toBe('RATE_LIMITED');

    // Wrong OTP fails, and 5 wrong attempts lock the challenge
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const badVerify = await buyerVerifyOtpPost(
        makeJsonRequest(
          'http://localhost:3000/api/buyer/auth/verify-otp',
          'POST',
          {
            challenge_id: otpJson.challenge_id,
            room_number: '611A',
            phone_number: '9123456789',
            otp: '000000',
          }
        )
      );
      expect(badVerify.status).toBe(401);
    }

    // Wait-free test: even correct OTP fails after 5 wrong attempts
    const lockedVerify = await buyerVerifyOtpPost(
      makeJsonRequest(
        'http://localhost:3000/api/buyer/auth/verify-otp',
        'POST',
        {
          challenge_id: otpJson.challenge_id,
          room_number: '611A',
          phone_number: '9123456789',
          otp: sentSms[0].otp,
        }
      )
    );
    expect(lockedVerify.status).toBe(429);

    // Issue fresh challenge on another phone/room vs same room after reset via direct verify test on Room 612
    const otpReq2 = await otpRequestPost(
      makeJsonRequest('http://localhost:3000/api/auth/otp/request', 'POST', {
        role: 'buyer',
        mode: 'register',
        room_number: '612B',
        phone_number: '9123456780',
      })
    );
    expect(otpReq2.status).toBe(200);
    const otpJson2 = await otpReq2.json();

    const okVerify = await buyerVerifyOtpPost(
      makeJsonRequest(
        'http://localhost:3000/api/buyer/auth/verify-otp',
        'POST',
        {
          challenge_id: otpJson2.challenge_id,
          room_number: '612B',
          phone_number: '9123456780',
          otp: sentSms[1].otp,
        }
      )
    );
    expect(okVerify.status).toBe(200);
    const okJson = await okVerify.json();
    expect(okJson.authenticated).toBe(true);
    expect(okJson.consumer.phone_number).toBe('+919123456780');
    expect(okJson.consumer.room_number).toBe('612B');

    const buyerCookie = okVerify.cookies.get(BUYER_COOKIE_NAME);
    expect(buyerCookie?.httpOnly).toBe(true);
    expect(buyerCookie?.maxAge).toBe(PERMANENT_SESSION_TTL_SECONDS);
    const verifiedToken = await verifyBuyerToken(buyerCookie?.value);
    expect(verifiedToken?.phone_number).toBe('+919123456780');
    expect(verifiedToken?.room_number).toBe('612B');

    // Subsequent /api/buyer visit with cookie stays logged in automatically
    const dashRes = await buyerGet(
      new NextRequest('http://localhost:3000/api/buyer', {
        headers: { cookie: `${BUYER_COOKIE_NAME}=${buyerCookie!.value}` },
      })
    );
    expect(dashRes.status).toBe(200);
    const dashJson = await dashRes.json();
    expect(dashJson.authenticated).toBe(true);
    expect(dashJson.consumer.device_id).toBe(verifiedToken!.device_id);
    expect(dashJson.consumer.room_number).toBe('612B');

    // Different buyer claiming occupied room 612 receives "Room number not available"
    const occupiedRoomRes = await otpRequestPost(
      makeJsonRequest('http://localhost:3000/api/auth/otp/request', 'POST', {
        role: 'buyer',
        mode: 'register',
        room_number: ' 612B ',
        phone_number: '9123456781',
      })
    );
    expect(occupiedRoomRes.status).toBe(400);
    const occupiedRoomJson = await occupiedRoomRes.json();
    expect(occupiedRoomJson.error).toContain('Room number not available');
    expect(occupiedRoomJson.error).toContain('Admin (customer service)');
  });

  it('supports multi-device sign-in and per-device sign-out without breaking active room heartbeats', async () => {
    const device1Login = await retailerLoginPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/login',
        'POST',
        { room_number: '101A', pin: '1111' },
        { 'x-forwarded-for': '10.0.1.1' }
      )
    );
    const device2Login = await retailerLoginPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/login',
        'POST',
        { room_number: '101A', pin: '1111' },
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
        { room_number: '101A' },
        { cookie: `${RETAILER_COOKIE_NAME}=${token2}` }
      )
    );
    expect(hbRes.status).toBe(200);
    const hbJson = await hbRes.json();
    expect(hbJson.retailer.is_open).toBe(true);

    // Even if token1 was held before logout, both tokens are independent stateless room tokens
    expect(await verifyRetailerToken(token1)).toEqual({
      room_number: '101A',
      phone_number: '+919800000101',
    });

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

  it('allows room-number-only fast entry for already-registered rooms and rejects unregistered rooms', async () => {
    const entryRes = await retailerRoomEntryPost(
      makeJsonRequest('http://localhost:3000/api/retailer/room-entry', 'POST', {
        room_number: '101A',
      })
    );
    expect(entryRes.status).toBe(200);
    const entryJson = await entryRes.json();
    expect(entryJson.authenticated).toBe(true);
    expect(entryJson.retailer.room_number).toBe('101A');
    expect(entryJson.retailer.pin_hash).toBeUndefined();
    expect(typeof entryJson.realtime_token).toBe('string');

    const cookie = entryRes.cookies.get(RETAILER_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.maxAge).toBe(PERMANENT_SESSION_TTL_SECONDS);
    expect((await verifyRetailerToken(cookie?.value))?.room_number).toBe('101A');

    const dashRes = await sellerDashboardGet(
      new NextRequest('http://localhost:3000/api/seller', {
        headers: { cookie: `${RETAILER_COOKIE_NAME}=${cookie!.value}` },
      })
    );
    expect(dashRes.status).toBe(200);
    expect((await dashRes.json()).retailer.room_number).toBe('101A');

    // Unregistered room number is rejected with 404 RETAILER_NOT_FOUND
    const unknownRes = await retailerRoomEntryPost(
      makeJsonRequest('http://localhost:3000/api/retailer/room-entry', 'POST', {
        room_number: '888A',
      })
    );
    expect(unknownRes.status).toBe(404);
    const unknownJson = await unknownRes.json();
    expect(unknownJson.code).toBe('RETAILER_NOT_FOUND');
  });

  it('allows no-login Go and Pick Up self-pickup orders end-to-end with blind pre-confirmation privacy', async () => {
    const anonDeviceId = 'anon-pickup-device-1';

    // 1. Unauthenticated buyer dashboard works via device_id
    const initBuyerRes = await buyerGet(
      new NextRequest(
        `http://localhost:3000/api/buyer?device_id=${anonDeviceId}`
      )
    );
    expect(initBuyerRes.status).toBe(200);
    const initBuyerJson = await initBuyerRes.json();
    expect(initBuyerJson.authenticated).toBe(false);

    // 2. Blind same-seller bundling works without login
    const bundleRes = await catalogSameSellerPost(
      makeJsonRequest('http://localhost:3000/api/catalog/same-seller', 'POST', {
        device_id: anonDeviceId,
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(bundleRes.status).toBe(200);
    const bundleJson = await bundleRes.json();
    expect(bundleJson.matched).toBe(true);
    expect(typeof bundleJson.candidate_token).toBe('string');

    // 3. Place self-pickup order without BUYER_COOKIE_NAME
    const orderRes = await ordersPost(
      makeJsonRequest('http://localhost:3000/api/orders', 'POST', {
        device_id: anonDeviceId,
        delivery_type: 'pickup',
        consumer_phone: '9876543210',
        candidate_token: bundleJson.candidate_token,
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(orderRes.status).toBe(201);
    const orderJson = await orderRes.json();
    expect(orderJson.order_view.order.status).toBe('pending_confirmation');
    // Seller identifiers strictly hidden pre-confirmation
    expect(orderJson.order_view.order.retailer_room).toBe('');
    expect(orderJson.order_view.retailer_name).toBe('');
    expect(orderJson.order_view.retailer_upi_id).toBe('');
    expect(orderJson.order_view.secret_letter).toBeNull();

    // 4. Seller accepts using room-entry session; buyer sees revealed room & code without login
    const actualOrder = await globalThis.__hosteldropRepository!.getOrderById(
      orderJson.order_view.order.id
    );
    expect(actualOrder).toBeTruthy();

    const sellerEntry = await retailerRoomEntryPost(
      makeJsonRequest('http://localhost:3000/api/retailer/room-entry', 'POST', {
        room_number: actualOrder!.retailer_room,
      })
    );
    const sellerCookie = sellerEntry.cookies.get(RETAILER_COOKIE_NAME)!.value;

    const acceptRes = await sellerAcceptOrderPost(
      makeJsonRequest(
        `http://localhost:3000/api/seller/orders/${actualOrder!.id}/accept`,
        'POST',
        {},
        { cookie: `${RETAILER_COOKIE_NAME}=${sellerCookie}` }
      ),
      { params: Promise.resolve({ id: actualOrder!.id }) }
    );
    expect(acceptRes.status).toBe(200);

    const revealedBuyerRes = await buyerGet(
      new NextRequest(
        `http://localhost:3000/api/buyer?device_id=${anonDeviceId}`
      )
    );
    const revealedJson = await revealedBuyerRes.json();
    expect(revealedJson.active_order.order.status).toBe('active');
    expect(revealedJson.active_order.order.retailer_room).toBe(
      actualOrder!.retailer_room
    );
    expect(revealedJson.active_order.secret_letter).toMatch(/^[AKPT]$/);

    // Receiver-side confirmation endpoint is disabled cleanly (410) in favor of seller handover verification
    const removedReceivedRes = await orderReceivedPost();
    expect(removedReceivedRes.status).toBe(410);

    // 5. Seller completes handover using the secret letter shown on the no-login buyer screen
    const verifyRes = await verifyHandoverPost(
      makeJsonRequest(
        `http://localhost:3000/api/seller/orders/${actualOrder!.id}/verify`,
        'POST',
        { letter: revealedJson.active_order.secret_letter },
        { cookie: `${RETAILER_COOKIE_NAME}=${sellerCookie}` }
      ),
      { params: Promise.resolve({ id: actualOrder!.id }) }
    );
    expect(verifyRes.status).toBe(200);

    const postHandoverBuyerRes = await buyerGet(
      new NextRequest(
        `http://localhost:3000/api/buyer?device_id=${anonDeviceId}`
      )
    );
    const postHandoverJson = await postHandoverBuyerRes.json();
    expect(postHandoverJson.active_order).toBeNull();
    expect(postHandoverJson.consumer.current_streak).toBe(1);
  });

  it('allows zero-login Room-to-Room Service when consumer_room is provided and requires consumer_room for delivery', async () => {
    // 1. Missing consumer_room on delivery returns 400 INVALID_INPUT
    const missingRoomRes = await ordersPost(
      makeJsonRequest('http://localhost:3000/api/orders', 'POST', {
        device_id: 'unauth-dev-1',
        delivery_type: 'delivery',
        consumer_phone: '9876543210',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(missingRoomRes.status).toBe(400);

    // 2. Unauthenticated consumer with consumer_room succeeds with zero login required
    const validDeliveryRes = await ordersPost(
      makeJsonRequest('http://localhost:3000/api/orders', 'POST', {
        device_id: 'unauth-dev-1',
        delivery_type: 'delivery',
        consumer_room: '615A',
        consumer_phone: '9876543210',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(validDeliveryRes.status).toBe(201);
    const validDeliveryJson = await validDeliveryRes.json();
    expect(validDeliveryJson.order_view.order.delivery_type).toBe('delivery');
    expect(validDeliveryJson.order_view.order.consumer_room).toBe('615A');
    expect(validDeliveryJson.order_view.order.delivery_fee_inr).toBe(5);
  });

  it('enforces cross-role room exclusivity and supports Admin customer-service room lookup, release, and reassignment', async () => {
    // 1. Consumer claims Room 505
    const buyer505 = await globalThis.__hosteldropEngine!.registerBuyerWithPhone({
      phone_number: '9888777666',
      room_number: ' 505A ',
      display_name: 'Riya',
    });
    expect(buyer505.room_number).toBe('505A');

    // Consumer already bound to 505 entering a wrong room (506) gets Admin customer-service guidance
    const wrongRoomOtpRes = await otpRequestPost(
      makeJsonRequest('http://localhost:3000/api/auth/otp/request', 'POST', {
        role: 'buyer',
        mode: 'signin',
        room_number: '506A',
        phone_number: '9888777666',
      })
    );
    expect(wrongRoomOtpRes.status).toBe(400);
    expect((await wrongRoomOtpRes.json()).error).toContain('Admin (customer service)');

    // Another person trying to use consumer-owned room 505 on retailer room-entry is blocked
    const crossRoleEntry = await retailerRoomEntryPost(
      makeJsonRequest('http://localhost:3000/api/retailer/room-entry', 'POST', {
        room_number: '505A',
      })
    );
    expect(crossRoleEntry.status).toBe(400);
    expect((await crossRoleEntry.json()).error).toContain(
      'Room number not available'
    );

    // Buyer logged into Room 505 cannot enter Seller Room 101 via room-entry
    const buyer505Token = await signBuyerToken(
      buyer505.device_id,
      '+919888777666',
      undefined,
      '505A'
    );
    const crossBuyerToSellerRes = await retailerRoomEntryPost(
      makeJsonRequest(
        'http://localhost:3000/api/retailer/room-entry',
        'POST',
        { room_number: '101A' },
        { cookie: `${BUYER_COOKIE_NAME}=${buyer505Token}` }
      )
    );
    expect(crossBuyerToSellerRes.status).toBe(403);
    expect((await crossBuyerToSellerRes.json()).error).toContain(
      'Admin (customer service)'
    );

    // 2. Admin releases/reassigns rooms safely
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;

    // Reassigning consumer from wrong Room 505 -> Room 509 frees 505
    const moveConsumerRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'admin_reassign_room',
          target_type: 'consumer',
          target_id: buyer505.device_id,
          new_room_number: ' 509A ',
        },
        { cookie: adminCookie }
      )
    );
    expect(moveConsumerRes.status).toBe(200);
    const moveConsumerJson = await moveConsumerRes.json();
    expect(moveConsumerJson.previous_room_number).toBe('505A');
    expect(moveConsumerJson.new_room_number).toBe('509A');
    expect(moveConsumerJson.consumer.room_number).toBe('509A');

    // Reassigning Retailer 101 -> 509 without release_conflicting_consumer fails cleanly
    const conflictMoveRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'admin_reassign_room',
          target_type: 'retailer',
          target_id: '101A',
          new_room_number: '509A',
          release_conflicting_consumer: false,
        },
        { cookie: adminCookie }
      )
    );
    expect(conflictMoveRes.status).toBe(400);

    // Admin releases consumer room 509 explicitly, then reassigns Retailer 101 -> 505 (cascading stock, orders & credentials)
    const releaseRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'admin_release_consumer_room',
          device_id: buyer505.device_id,
        },
        { cookie: adminCookie }
      )
    );
    expect(releaseRes.status).toBe(200);
    expect((await releaseRes.json()).consumer.room_number).toBeNull();

    const moveRetailerRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'admin_reassign_room',
          target_type: 'retailer',
          target_id: '101A',
          new_room_number: '505A',
        },
        { cookie: adminCookie }
      )
    );
    expect(moveRetailerRes.status).toBe(200);
    const moveRetailerJson = await moveRetailerRes.json();
    expect(moveRetailerJson.previous_room_number).toBe('101A');
    expect(moveRetailerJson.new_room_number).toBe('505A');

    // Fast entry & PIN login now work for reassigned Room 505 and Room 101 is freed
    const reassignedEntryRes = await retailerRoomEntryPost(
      makeJsonRequest('http://localhost:3000/api/retailer/room-entry', 'POST', {
        room_number: '505A',
      })
    );
    expect(reassignedEntryRes.status).toBe(200);
    expect((await reassignedEntryRes.json()).retailer.room_number).toBe('505A');

    const oldRoomEntryRes = await retailerRoomEntryPost(
      makeJsonRequest('http://localhost:3000/api/retailer/room-entry', 'POST', {
        room_number: '101A',
      })
    );
    expect(oldRoomEntryRes.status).toBe(404);

    // Verify 0006 SQL migration defines admin_reassign_room, admin_release_consumer_room, and ON UPDATE CASCADE
    const migration0006Sql = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0006_room_exclusivity_and_admin_reassignment.sql'
      ),
      'utf8'
    );
    expect(migration0006Sql).toContain('ON UPDATE CASCADE');
    expect(migration0006Sql).toContain('CREATE OR REPLACE FUNCTION public.admin_reassign_room');
    expect(migration0006Sql).toContain('CREATE OR REPLACE FUNCTION public.admin_release_consumer_room');
    expect(migration0006Sql).toContain('SECURITY DEFINER');
  });

  it('supports minimal retailer application request, Admin pop-up queue Accept/Decline, first-access PIN setup, and self-excluded mode switching', async () => {
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;

    // 1. Rejects invalid room_number formats
    for (const badRoom of ['611', '714', '714E', '014A', '012A', '100A', '931B', '999D', '101E', '12A', '6111A', 'ABC']) {
      const badRes = await retailerRequestPost(
        makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
          room_number: badRoom,
          phone_number: '9876500001',
        })
      );
      expect(badRes.status).toBe(400);
    }

    // 2. Accepts valid room_number (auto-uppercasing '611a' -> '611A')
    const reqRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '611a',
        phone_number: '9876500001',
      })
    );
    expect(reqRes.status).toBe(201);
    const reqJson = await reqRes.json();
    expect(reqJson.request.room_number).toBe('611A');
    expect(reqJson.request.phone_number).toBe('+919876500001');
    expect(reqJson.request.status).toBe('pending');

    // 3. Blocks duplicate room_number with exact warning "This ID already exists."
    const dupRoomRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '611A',
        phone_number: '9876500002',
      })
    );
    expect(dupRoomRes.status).toBe(400);
    expect((await dupRoomRes.json()).error).toBe('This ID already exists.');

    // 4. Blocks duplicate mobile number (1 retailer per mobile number)
    const dupPhoneRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '612B',
        phone_number: '9876500001',
      })
    );
    expect(dupPhoneRes.status).toBe(400);

    // 5. Status check confirms request stays pending until Admin acts
    const pendingStatusRes = await retailerRequestGet(
      new NextRequest(
        'http://localhost:3000/api/retailer/request?room_number=611A'
      )
    );
    expect(pendingStatusRes.status).toBe(200);
    expect(await pendingStatusRes.json()).toEqual({
      status: 'pending',
      room_number: '611A',
      pin_setup_required: false,
    });

    // 6. Admin sees request in live queue and can Decline/Reject it cleanly
    const adminList1 = await adminGet(
      new NextRequest('http://localhost:3000/api/admin', {
        headers: { cookie: adminCookie },
      })
    );
    const adminJson1 = await adminList1.json();
    expect(adminJson1.retailer_requests).toHaveLength(1);
    expect(adminJson1.retailer_requests[0].room_number).toBe('611A');

    const declineRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'decline_retailer_request',
          request_id: reqJson.request.id,
        },
        { cookie: adminCookie }
      )
    );
    expect(declineRes.status).toBe(200);

    const declinedStatusRes = await retailerRequestGet(
      new NextRequest(
        'http://localhost:3000/api/retailer/request?room_number=611A'
      )
    );
    expect(declinedStatusRes.status).toBe(200);
    expect(await declinedStatusRes.json()).toEqual({
      status: 'declined',
      room_number: '611A',
      pin_setup_required: false,
    });

    // Room 611A can still re-apply after Decline
    const reReqRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '611a',
        phone_number: '9876500001',
      })
    );
    expect(reReqRes.status).toBe(201);
    const reReqJson = await reReqRes.json();

    // 7. Admin clicks Accept -> approves retailer ID with pin_setup_required=true
    const approveRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'approve_retailer_request',
          request_id: reReqJson.request.id,
        },
        { cookie: adminCookie }
      )
    );
    expect(approveRes.status).toBe(200);

    const statusRes = await retailerRequestGet(
      new NextRequest(
        'http://localhost:3000/api/retailer/request?room_number=611A'
      )
    );
    expect((await statusRes.json())).toEqual({
      status: 'approved',
      room_number: '611A',
      pin_setup_required: true,
    });

    // Login before setting PIN returns PIN_SETUP_REQUIRED
    const prePinLoginRes = await retailerLoginPost(
      makeJsonRequest('http://localhost:3000/api/retailer/login', 'POST', {
        room_number: '611A',
        pin: '1234',
      })
    );
    expect(prePinLoginRes.status).toBe(403);
    expect((await prePinLoginRes.json()).code).toBe('PIN_SETUP_REQUIRED');

    // 7. First-access PIN setup sets bcrypt PIN and issues HTTP-only session cookie
    const setupPinRes = await retailerSetupPinPost(
      makeJsonRequest('http://localhost:3000/api/retailer/setup-pin', 'POST', {
        room_number: '611A',
        pin: '6110',
      })
    );
    expect(setupPinRes.status).toBe(200);
    const setupCookie = setupPinRes.cookies.get(RETAILER_COOKIE_NAME)?.value;
    expect(setupCookie).toBeTruthy();

    // Returning retailer signs in with Room Number + PIN only
    const loginRes = await retailerLoginPost(
      makeJsonRequest('http://localhost:3000/api/retailer/login', 'POST', {
        room_number: '611a',
        pin: '6110',
      })
    );
    expect(loginRes.status).toBe(200);

    // 8. Logged-in retailer browsing Consumer storefront excludes their own room_number
    await globalThis.__hosteldropEngine!.updateRetailerSettings('611A', {
      is_open: true,
      upi_id: 'room611a@upi',
    });
    await globalThis.__hosteldropEngine!.updateRetailerStock(
      '611A',
      'maggi-2-min-masala',
      5
    );

    // Even on Self-Pickup, logged-in retailer 611A is excluded from matching with 611A
    const selfOrderRes = await ordersPost(
      makeJsonRequest(
        'http://localhost:3000/api/orders',
        'POST',
        {
          device_id: 'retailer-mode-switch-dev',
          delivery_type: 'pickup',
          consumer_phone: '9876543210',
          items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
        },
        { cookie: `${RETAILER_COOKIE_NAME}=${setupCookie}` }
      )
    );
    expect(selfOrderRes.status).toBe(201);
    const selfOrderJson = await selfOrderRes.json();
    expect(selfOrderJson.order_view.order.retailer_room).not.toBe('611A');

    const catRes = await catalogGet(
      new NextRequest('http://localhost:3000/api/catalog', {
        headers: { cookie: `${RETAILER_COOKIE_NAME}=${setupCookie}` },
      })
    );
    expect(catRes.status).toBe(200);
  });

  it('persists retailer verification requests with reason, enforces cross-role uniqueness, exposes pending+recent history with no-store on /api/admin, and supports Approve/Reject', async () => {
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;

    // Consumer already registered to 615A blocks retailer verification request for 615A
    await globalThis.__hosteldropEngine!.registerBuyerWithPhone({
      phone_number: '9777111222',
      room_number: '615A',
    });
    const blockedByConsumerRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '615A',
        phone_number: '9777111333',
        reason: 'Snacks counter',
      })
    );
    expect(blockedByConsumerRes.status).toBe(400);

    // Valid permission request with reason is persisted and immediately visible on /api/admin
    const req1Res = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '702b',
        phone_number: '9777111444',
        reason: 'Late-night noodles & drinks',
      })
    );
    expect(req1Res.status).toBe(201);
    const req1Json = await req1Res.json();
    expect(req1Json.request.room_number).toBe('702B');
    expect(req1Json.request.reason).toBe('Late-night noodles & drinks');
    expect(req1Json.request.status).toBe('pending');

    const adminListRes = await adminGet(
      new NextRequest('http://localhost:3000/api/admin', {
        headers: { cookie: adminCookie },
      })
    );
    expect(adminListRes.status).toBe(200);
    expect(adminListRes.headers.get('cache-control')).toContain('no-store');
    const adminListJson = await adminListRes.json();
    expect(adminListJson.retailer_requests).toHaveLength(1);
    expect(adminListJson.retailer_requests[0].reason).toBe(
      'Late-night noodles & drinks'
    );

    // Approve 702B -> stays visible in recent history as approved & grants PIN setup
    const approveRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        { action: 'approve_retailer_request', request_id: req1Json.request.id },
        { cookie: adminCookie }
      )
    );
    expect(approveRes.status).toBe(200);

    // Submit a 2nd request 703C and test reject_retailer_request alias
    const req2Res = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: '703C',
        phone_number: '9777111555',
      })
    );
    expect(req2Res.status).toBe(201);
    const req2Json = await req2Res.json();

    const adminAfterBoth = await (
      await adminGet(
        new NextRequest('http://localhost:3000/api/admin', {
          headers: { cookie: adminCookie },
        })
      )
    ).json();
    // Pending request 703C is sorted first, followed by approved 702B
    expect(adminAfterBoth.retailer_requests).toHaveLength(2);
    expect(adminAfterBoth.retailer_requests[0].room_number).toBe('703C');
    expect(adminAfterBoth.retailer_requests[0].status).toBe('pending');
    expect(adminAfterBoth.retailer_requests[1].room_number).toBe('702B');
    expect(adminAfterBoth.retailer_requests[1].status).toBe('approved');

    const rejectRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        { action: 'reject_retailer_request', request_id: req2Json.request.id },
        { cookie: adminCookie }
      )
    );
    expect(rejectRes.status).toBe(200);

    const status703 = await (
      await retailerRequestGet(
        new NextRequest(
          'http://localhost:3000/api/retailer/request?room_number=703C'
        )
      )
    ).json();
    expect(status703.status).toBe('declined');

    // Verify 0009 & 0013 SQL migrations define SECURITY DEFINER RPCs & service_role grants
    const migration0009 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0009_retailer_verification_requests_rpcs.sql'
      ),
      'utf8'
    );
    expect(migration0009).toContain('submit_retailer_verification_request');
    expect(migration0009).toContain('list_retailer_verification_requests');
    expect(migration0009).toContain('approve_retailer_verification_request');
    expect(migration0009).toContain('decline_retailer_verification_request');
    expect(migration0009).toContain('SECURITY DEFINER');

    const migration0013 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0013_fix_spin_and_request_permissions.sql'
      ),
      'utf8'
    );
    expect(migration0013).toContain('GRANT ALL ON TABLE public.spin_reward_claims TO service_role');
    expect(migration0013).toContain('get_spin_reward_settings');
    expect(migration0013).toContain('list_spin_reward_claims');
    expect(migration0013).toContain('get_retailer_verification_request_status');
  });

  it('persists explicit Admin and Retailer save actions across /api/admin, /api/seller, and /api/catalog', async () => {
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;

    // 1. Admin edits retailer profile & settings via update_retailer and verifies persistence
    const badAdminUpiRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'update_retailer',
          room_number: '101A',
          seller_name: 'Aarav Store',
          upi_id: 'invalid-upi-no-at',
        },
        { cookie: adminCookie }
      )
    );
    expect(badAdminUpiRes.status).toBe(400);

    const adminRetailerSaveRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'update_retailer',
          room_number: '101A',
          seller_name: 'Aarav Night Mart',
          upi_id: 'aarav101@okaxis',
          is_open: true,
          offers_delivery: true,
        },
        { cookie: adminCookie }
      )
    );
    expect(adminRetailerSaveRes.status).toBe(200);
    const adminRetailerSaveJson = await adminRetailerSaveRes.json();
    expect(adminRetailerSaveJson.retailer.seller_name).toBe('Aarav Night Mart');
    expect(adminRetailerSaveJson.retailer.upi_id).toBe('aarav101@okaxis');

    // 2. Admin adds and edits a catalog product (strictly snacks/others/desserts)
    const addProdRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'add_product',
          name: 'Tedhe Medhe',
          category: 'snacks',
          uniform_price_inr: 20,
          is_active: true,
        },
        { cookie: adminCookie }
      )
    );
    expect(addProdRes.status).toBe(201);
    const addProdJson = await addProdRes.json();

    const editProdRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'audit_product',
          product_id: addProdJson.product.id,
          name: 'Tedhe Medhe Masala',
          category: 'snacks',
          uniform_price_inr: 25,
          needs_admin_audit: false,
        },
        { cookie: adminCookie }
      )
    );
    expect(editProdRes.status).toBe(200);

    // Verify Admin GET reload reflects saved edits
    const adminReload = await (
      await adminGet(
        new NextRequest('http://localhost:3000/api/admin', {
          headers: { cookie: adminCookie },
        })
      )
    ).json();
    const r101 = adminReload.retailers.find(
      (r: { room_number: string }) => r.room_number === '101A'
    );
    expect(r101.seller_name).toBe('Aarav Night Mart');
    expect(r101.upi_id).toBe('aarav101@okaxis');
    const savedProd = adminReload.products.find(
      (p: { id: string }) => p.id === addProdJson.product.id
    );
    expect(savedProd.name).toBe('Tedhe Medhe Masala');
    expect(savedProd.uniform_price_inr).toBe(25);

    // 3. Retailer logs in and saves settings + stock/price updates via /api/seller/settings & /api/seller/stock
    const loginRes = await retailerLoginPost(
      makeJsonRequest('http://localhost:3000/api/retailer/login', 'POST', {
        room_number: '101A',
        pin: '1111',
      })
    );
    expect(loginRes.status).toBe(200);
    const retailerCookie = loginRes.headers.get('set-cookie')!;

    const badSettingsRes = await sellerSettingsPatch(
      makeJsonRequest(
        'http://localhost:3000/api/seller/settings',
        'PATCH',
        {
          room_number: '101A',
          seller_name: '   ',
        },
        { cookie: retailerCookie }
      )
    );
    expect(badSettingsRes.status).toBe(400);

    const goodSettingsRes = await sellerSettingsPatch(
      makeJsonRequest(
        'http://localhost:3000/api/seller/settings',
        'PATCH',
        {
          room_number: '101A',
          seller_name: 'Room 101 Express',
          upi_id: 'express101@upi',
          is_open: true,
          offers_delivery: false,
        },
        { cookie: retailerCookie }
      )
    );
    expect(goodSettingsRes.status).toBe(200);

    const stockPutRes = await sellerStockPut(
      makeJsonRequest(
        'http://localhost:3000/api/seller/stock',
        'PUT',
        {
          room_number: '101A',
          product_id: addProdJson.product.id,
          quantity: 7,
          price_inr: 22,
        },
        { cookie: retailerCookie }
      )
    );
    expect(stockPutRes.status).toBe(200);

    // Reload seller dashboard & admin dashboard to confirm persistence across views
    const sellerDash = await (
      await sellerDashboardGet(
        new NextRequest('http://localhost:3000/api/seller?room_number=101A', {
          headers: { cookie: retailerCookie },
        })
      )
    ).json();
    expect(sellerDash.retailer.seller_name).toBe('Room 101 Express');
    expect(sellerDash.retailer.upi_id).toBe('express101@upi');
    expect(sellerDash.retailer.offers_delivery).toBe(false);
    const sellerProd = sellerDash.products.find(
      (p: { id: string }) => p.id === addProdJson.product.id
    );
    expect(sellerProd.quantity).toBe(7);
    expect(sellerProd.effective_price_inr).toBe(22);

    const adminAfterSellerSave = await (
      await adminGet(
        new NextRequest('http://localhost:3000/api/admin', {
          headers: { cookie: adminCookie },
        })
      )
    ).json();
    const r101After = adminAfterSellerSave.retailers.find(
      (r: { room_number: string }) => r.room_number === '101A'
    );
    expect(r101After.seller_name).toBe('Room 101 Express');
    expect(r101After.upi_id).toBe('express101@upi');
    expect(r101After.offers_delivery).toBe(false);
  });

  it('builds complete Admin account_directory with Room, Phone, Credit & Dues, and PIN Used, without leaking credentials publicly', async () => {
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;

    // Register a consumer so both retailers and consumers appear in account_directory
    await globalThis.__hosteldropEngine!.registerBuyerWithPhone({
      phone_number: '9666111222',
      room_number: '619A',
      display_name: 'Nikhil Buyer',
    });

    const adminRes = await adminGet(
      new NextRequest('http://localhost:3000/api/admin', {
        headers: { cookie: adminCookie },
      })
    );
    expect(adminRes.status).toBe(200);
    const rawAdminText = await adminRes.text();
    expect(rawAdminText).not.toContain('pin_hash');
    expect(rawAdminText).not.toContain('pin_encrypted');
    const adminJson = JSON.parse(rawAdminText);

    const directory = adminJson.account_directory as Array<{
      role: string;
      room_number: string | null;
      phone_number: string | null;
      credit_balance_inr: number;
      unpaid_dues_inr: number;
      pin_used: string | null;
    }>;
    expect(Array.isArray(directory)).toBe(true);
    const r101Dir = directory.find(
      (d) => d.role === 'retailer' && d.room_number === '101A'
    );
    expect(r101Dir).toBeDefined();
    expect(r101Dir?.phone_number).toBe('+919800000101');
    expect(r101Dir?.pin_used).toBe('1111');

    const c619Dir = directory.find(
      (d) => d.role === 'consumer' && d.room_number === '619A'
    );
    expect(c619Dir).toBeDefined();
    expect(c619Dir?.phone_number).toBe('+919666111222');
    expect(c619Dir?.pin_used).toBeNull();

    // Public catalog and seller dashboard never expose pin_used, pin_encrypted, or pin_hash
    const catText = await (await catalogGet()).text();
    expect(catText).not.toContain('pin_used');
    expect(catText).not.toContain('pin_hash');
    expect(catText).not.toContain('pin_encrypted');

    // Admin updates Room 101 phone, credit, dues, and PIN via admin_save_account
    const saveRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'admin_save_account',
          target_type: 'retailer',
          target_id: '101A',
          new_room_number: '101A',
          phone_number: '9888777666',
          credit_balance_inr: 15,
          unpaid_dues_inr: 3,
          pin: '7531',
        },
        { cookie: adminCookie }
      )
    );
    expect(saveRes.status).toBe(200);
    const saveJson = await saveRes.json();
    expect(saveJson.retailer.phone_number).toBe('+919888777666');
    expect(saveJson.retailer.credit_balance_inr).toBe(15);
    expect(saveJson.retailer.unpaid_dues_inr).toBe(3);
    expect(saveJson.retailer.pin_used).toBe('7531');

    // Retailer can now log in using the updated PIN (7531)
    const loginNewPinRes = await retailerLoginPost(
      makeJsonRequest('http://localhost:3000/api/retailer/login', 'POST', {
        room_number: '101A',
        pin: '7531',
      })
    );
    expect(loginNewPinRes.status).toBe(200);

    // Verify exact column order in AdminApp.tsx UI
    const adminAppSource = readFileSync(
      resolve(process.cwd(), 'components/AdminApp.tsx'),
      'utf8'
    );
    const col1Idx = adminAppSource.indexOf('1. Room Number');
    const col2Idx = adminAppSource.indexOf('2. Phone Number');
    const col3Idx = adminAppSource.indexOf('3. Credit &amp; Dues');
    const col4Idx = adminAppSource.indexOf('4. PIN Used');
    expect(col1Idx).toBeGreaterThan(-1);
    expect(col2Idx).toBeGreaterThan(col1Idx);
    expect(col3Idx).toBeGreaterThan(col2Idx);
    expect(col4Idx).toBeGreaterThan(col3Idx);
  });

  it('accepts 101A–930D (including 930D) on /api/retailer/request, rejects out-of-range/bad-suffix rooms with unified hint, and verifies 0009/0018 SQL have no A/B/C-only regex', async () => {
    const req930D = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        room_number: ' 930d ',
        phone_number: '9777666555',
      })
    );
    expect(req930D.status).toBe(201);
    const json930D = await req930D.json();
    expect(json930D.request.room_number).toBe('930D');

    for (const invalidRoom of ['714', '714E', '014A', '100A', '931B']) {
      const badRes = await retailerRequestPost(
        makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
          room_number: invalidRoom,
          phone_number: '9777666554',
        })
      );
      expect(badRes.status).toBe(400);
      const badJson = await badRes.json();
      expect(badJson.error).toBe(
        'Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      );
    }

    const sql0009 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0009_retailer_verification_requests_rpcs.sql'
      ),
      'utf8'
    );
    expect(sql0009).not.toContain('A, B, or C');
    expect(sql0009).not.toContain('^[0-9]{3}[ABC]$');
    expect(sql0009).toContain('101–930 followed by A, B, C, or D');

    // "Create a Seller / Create an ID" persists seller_name, normalizes 714d -> 714D, and validates Indian mobile
    const badPhoneRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        seller_name: 'Bad Phone Mart',
        room_number: '714d',
        phone_number: '5551234567',
      })
    );
    expect(badPhoneRes.status).toBe(400);
    expect((await badPhoneRes.json()).error).toBe(
      'Enter a valid 10-digit mobile number'
    );

    const createSellerRes = await retailerRequestPost(
      makeJsonRequest('http://localhost:3000/api/retailer/request', 'POST', {
        seller_name: 'Midnight Munchies',
        room_number: '714d',
        phone_number: '9777666444',
      })
    );
    expect(createSellerRes.status).toBe(201);
    const createSellerJson = await createSellerRes.json();
    expect(createSellerJson.request.room_number).toBe('714D');
    expect(createSellerJson.request.seller_name).toBe('Midnight Munchies');

    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;
    const approveSellerRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'approve_retailer_request',
          request_id: createSellerJson.request.id,
        },
        { cookie: adminCookie }
      )
    );
    expect(approveSellerRes.status).toBe(200);
    const approveSellerJson = await approveSellerRes.json();
    expect(approveSellerJson.retailer.room_number).toBe('714D');
    expect(approveSellerJson.retailer.seller_name).toBe('Midnight Munchies');

    const sql0022 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0022_retailer_request_seller_name.sql'
      ),
      'utf8'
    );
    expect(sql0022).toContain('ADD COLUMN IF NOT EXISTS seller_name');
    expect(sql0022).toContain('_is_valid_room_number');
  });

  it('links submitted consumer_phone to consumer account on order creation and resolves phone numbers across orders and seller requests in /api/admin account_directory', async () => {
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-admin-key-sms')}`;
    const engine = globalThis.__hosteldropEngine!;
    const repo = globalThis.__hosteldropRepository!;

    // 1. Guest consumer places a Room-to-Room order with consumer_phone -> linked onto consumer_devices & shown in /api/admin
    const orderRes = await ordersPost(
      makeJsonRequest('http://localhost:3000/api/orders', 'POST', {
        device_id: 'dev-dir-guest-1',
        delivery_type: 'delivery',
        consumer_room: '718D',
        consumer_phone: '+91 98111-22334',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(orderRes.status).toBe(201);

    // 2. Historical device with null phone_number & null room_number but an existing order + retailer missing profile phone with a verification request
    await repo.upsertConsumerDevice({
      device_id: 'dev-dir-legacy-1',
      room_number: null,
      display_name: null,
      phone_number: null,
      phone_verified_at: null,
      is_blocked: false,
      blocked_reason: null,
      current_streak: 0,
      strikes_count: 0,
      last_strike_at: null,
      frozen_until: null,
      recent_seller_rooms: [],
      refusal_timestamps: [],
    });
    await repo.createOrder(
      {
        id: 'ord_legacy_dir_1',
        device_id: 'dev-dir-legacy-1',
        retailer_room: '101A',
        delivery_type: 'delivery',
        delivery_fee_inr: 5,
        consumer_room: '720A',
        consumer_phone: '9822233445',
        subtotal_inr: 20,
        total_payable_inr: 25,
        commission_inr: 1,
        status: 'completed',
        rerouted_from_order_id: null,
        wrong_attempts: 0,
        is_flagged: false,
        created_at: new Date().toISOString(),
        expires_at: new Date().toISOString(),
        accepted_at: new Date().toISOString(),
        completed_at: new Date().toISOString(),
      },
      [
        {
          id: 'item_legacy_dir_1',
          order_id: 'ord_legacy_dir_1',
          product_id: 'maggi-2-min-masala',
          product_name: 'Maggi 2-Min Masala',
          unit_price_inr: 20,
          quantity: 1,
          line_total_inr: 20,
        },
      ],
      { order_id: 'ord_legacy_dir_1', letter: 'A' }
    );

    const r204 = await repo.getRetailerByRoom('204B');
    await repo.upsertRetailer({
      ...r204!,
      phone_number: null,
      phone_verified_at: null,
    });
    await repo.upsertRetailerVerificationRequest({
      id: 'rreq_204b_hist',
      room_number: '204B',
      phone_number: '+919833344556',
      reason: 'Fallback seller phone check',
      status: 'approved',
      created_at: new Date().toISOString(),
      reviewed_at: new Date().toISOString(),
    });

    // 3. Verified consumer whose phone_number is already set keeps their verified profile phone even if placing an order with a different number
    await engine.registerBuyerWithPhone({
      phone_number: '9844455667',
      room_number: '721B',
      preferred_device_id: 'dev-dir-verified-1',
    });
    await ordersPost(
      makeJsonRequest('http://localhost:3000/api/orders', 'POST', {
        device_id: 'dev-dir-verified-1',
        delivery_type: 'pickup',
        consumer_phone: '9855566778',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );

    const adminRes = await adminGet(
      new NextRequest('http://localhost:3000/api/admin', {
        headers: { cookie: adminCookie },
      })
    );
    expect(adminRes.status).toBe(200);
    const adminJson = await adminRes.json();
    const directory = adminJson.account_directory as Array<{
      id: string;
      role: string;
      room_number: string | null;
      phone_number: string | null;
    }>;

    const guestEntry = directory.find(
      (d) => d.role === 'consumer' && d.id === 'dev-dir-guest-1'
    );
    expect(guestEntry?.room_number).toBe('718D');
    expect(guestEntry?.phone_number).toBe('9811122334');

    const legacyEntry = directory.find(
      (d) => d.role === 'consumer' && d.id === 'dev-dir-legacy-1'
    );
    expect(legacyEntry?.room_number).toBe('720A');
    expect(legacyEntry?.phone_number).toBe('9822233445');

    const r204Entry = directory.find(
      (d) => d.role === 'retailer' && d.room_number === '204B'
    );
    expect(r204Entry?.phone_number).toBe('+919833344556');

    const verifiedEntry = directory.find(
      (d) => d.role === 'consumer' && d.id === 'dev-dir-verified-1'
    );
    expect(verifiedEntry?.phone_number).toBe('+919844455667');
  });
});
