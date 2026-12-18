import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSeededRepository, HostelDropEngine } from '@/lib/engine';
import {
  ADMIN_COOKIE_NAME,
  computeAdminSessionToken,
} from '@/lib/server/admin-auth';
import { GET as adminGet, POST as adminPost } from '@/app/api/admin/route';
import { GET as buyerGet } from '@/app/api/buyer/route';
import { POST as spinPost } from '@/app/api/streak/spin/route';

function resetEngine(randomVal: number = 0.5) {
  const repo = createSeededRepository(new Date().toISOString());
  globalThis.__hosteldropRepository = repo;
  globalThis.__hosteldropEngine = new HostelDropEngine({
    repository: repo,
    random: () => randomVal,
  });
  return repo;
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

describe('Streak Spin Wheel & Admin Odds Configuration', () => {
  beforeEach(() => {
    process.env.ADMIN_ACCESS_KEY = 'test-spin-admin-key';
    resetEngine(0.5);
  });

  it('blocks spinning before 20 orders and exposes Admin-configured defaults on /api/buyer', async () => {
    const devId = 'spin-buyer-1';
    const buyerRes = await buyerGet(
      new NextRequest(`http://localhost:3000/api/buyer?device_id=${devId}`)
    );
    expect(buyerRes.status).toBe(200);
    const buyerJson = await buyerRes.json();
    expect(buyerJson.spin_settings.reward_title).toBe('Special Surprise Voucher');
    expect(buyerJson.spin_settings.win_probability_pct).toBe(10);

    const earlySpin = await spinPost(
      makeJsonRequest('http://localhost:3000/api/streak/spin', 'POST', {
        device_id: devId,
      })
    );
    expect(earlySpin.status).toBe(400);
    const earlyJson = await earlySpin.json();
    expect(earlyJson.code).toBe('INSUFFICIENT_STREAK');
  });

  it('resets streak immediately on spin, awards win when roll < admin win_probability_pct, blocks replay, and allows Admin fulfillment', async () => {
    const repo = resetEngine(0.05); // 5% roll < default 10% win odds
    const buyer = await globalThis.__hosteldropEngine!.registerBuyerWithPhone({
      phone_number: '9777666555',
      room_number: '620B',
    });
    await repo.upsertConsumerDevice({
      ...buyer,
      current_streak: 20,
    });

    // Admin updates reward title and win odds (e.g. 15%)
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-spin-admin-key')}`;
    const updRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'update_spin_settings',
          reward_title: 'Tata Surprise Gift Card',
          reward_description: 'Fulfilled directly by Knock Knock Admin',
          win_probability_pct: 15,
        },
        { cookie: adminCookie }
      )
    );
    expect(updRes.status).toBe(200);
    const updJson = await updRes.json();
    expect(updJson.spin_settings.reward_title).toBe('Tata Surprise Gift Card');
    expect(updJson.spin_settings.win_probability_pct).toBe(15);

    // Buyer spins -> wins on slice 0, streak immediately resets to 0
    const winRes = await spinPost(
      makeJsonRequest('http://localhost:3000/api/streak/spin', 'POST', {
        device_id: buyer.device_id,
      })
    );
    expect(winRes.status).toBe(200);
    const winJson = await winRes.json();
    expect(winJson.outcome).toBe('win');
    expect(winJson.slice_index).toBe(0);
    expect(winJson.reward_title).toBe('Tata Surprise Gift Card');
    expect(winJson.consumer.current_streak).toBe(0);
    expect(winJson.spin_claim.status).toBe('pending');
    expect(winJson.spin_claim.consumer_room).toBe('620B');

    // Immediate replay / refresh exploit fails because streak was already consumed
    const replayRes = await spinPost(
      makeJsonRequest('http://localhost:3000/api/streak/spin', 'POST', {
        device_id: buyer.device_id,
      })
    );
    expect(replayRes.status).toBe(400);
    expect((await replayRes.json()).code).toBe('INSUFFICIENT_STREAK');

    // Admin sees spin in log and marks winning reward fulfilled
    const adminDash = await (
      await adminGet(
        new NextRequest('http://localhost:3000/api/admin', {
          headers: { cookie: adminCookie },
        })
      )
    ).json();
    expect(adminDash.spin_claims).toHaveLength(1);
    expect(adminDash.spin_claims[0].reward_title).toBe('Tata Surprise Gift Card');

    const fulfillRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'fulfill_spin_reward',
          claim_id: winJson.spin_claim.id,
        },
        { cookie: adminCookie }
      )
    );
    expect(fulfillRes.status).toBe(200);
    const fulfillJson = await fulfillRes.json();
    expect(fulfillJson.spin_claim.status).toBe('fulfilled');
    expect(fulfillJson.spin_claim.fulfilled_at).toBeTruthy();
  });

  it('lands on a No Reward slice when roll >= win_probability_pct and verifies 0007 SQL migration', async () => {
    const repo = resetEngine(0.5); // 50% roll >= 10% default win odds
    const buyer = await globalThis.__hosteldropEngine!.getOrCreateConsumerDevice(
      'spin-loss-dev'
    );
    await repo.upsertConsumerDevice({
      ...buyer,
      current_streak: 20,
    });

    const lossRes = await spinPost(
      makeJsonRequest('http://localhost:3000/api/streak/spin', 'POST', {
        device_id: 'spin-loss-dev',
      })
    );
    expect(lossRes.status).toBe(200);
    const lossJson = await lossRes.json();
    expect(lossJson.outcome).toBe('no_reward');
    expect(lossJson.slice_index).toBeGreaterThanOrEqual(1);
    expect(lossJson.slice_index).toBeLessThanOrEqual(7);
    expect(lossJson.spin_claim.status).toBe('no_reward');
    expect(lossJson.consumer.current_streak).toBe(0);

    // Cannot mark a No Reward spin as fulfilled
    const adminCookie = `${ADMIN_COOKIE_NAME}=${computeAdminSessionToken('test-spin-admin-key')}`;
    const badFulfillRes = await adminPost(
      makeJsonRequest(
        'http://localhost:3000/api/admin',
        'POST',
        {
          action: 'fulfill_spin_reward',
          claim_id: lossJson.spin_claim.id,
        },
        { cookie: adminCookie }
      )
    );
    expect(badFulfillRes.status).toBe(400);

    const migration0007Sql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/0007_spin_wheel_rewards.sql'),
      'utf8'
    );
    expect(migration0007Sql).toContain('CREATE TABLE IF NOT EXISTS public.spin_reward_settings');
    expect(migration0007Sql).toContain('CREATE TABLE IF NOT EXISTS public.spin_reward_claims');
    expect(migration0007Sql).toContain('CREATE OR REPLACE FUNCTION public.spin_streak_wheel');
    expect(migration0007Sql).toContain('CREATE OR REPLACE FUNCTION public.admin_fulfill_spin_reward');
    expect(migration0007Sql).toContain('SECURITY DEFINER');
  });
});
