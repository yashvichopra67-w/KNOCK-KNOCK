import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { isAdminRequestAuthorized } from '@/lib/server/admin-auth';

function unauthorizedResponse(configured: boolean) {
  if (!configured) {
    return NextResponse.json(
      {
        error: 'ADMIN_ACCESS_KEY is not configured on the server.',
        code: 'ADMIN_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }
  return NextResponse.json(
    { error: 'Admin authentication required.', code: 'UNAUTHORIZED' },
    { status: 401 }
  );
}

export async function GET(req: NextRequest) {
  const auth = isAdminRequestAuthorized(req);
  if (!auth.authorized) {
    return unauthorizedResponse(auth.configured);
  }

  try {
    const data = await getEngine().getAdminDashboardData();
    return NextResponse.json(
      {
        ...data,
        server_time: new Date().toISOString(),
      },
      {
        headers: { 'Cache-Control': 'no-store, max-age=0' },
      }
    );
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(req: NextRequest) {
  const auth = isAdminRequestAuthorized(req);
  if (!auth.authorized) {
    return unauthorizedResponse(auth.configured);
  }

  try {
    const body = await req.json();
    const engine = getEngine();

    switch (body.action) {
      case 'update_retailer': {
        const retailer = await engine.adminUpdateRetailer(
          String(body.room_number ?? ''),
          {
            seller_name:
              typeof body.seller_name === 'string'
                ? body.seller_name
                : undefined,
            upi_id:
              typeof body.upi_id === 'string' ? body.upi_id : undefined,
            is_open:
              typeof body.is_open === 'boolean' ? body.is_open : undefined,
            offers_delivery:
              typeof body.offers_delivery === 'boolean'
                ? body.offers_delivery
                : undefined,
          }
        );
        return NextResponse.json({ retailer });
      }
      case 'settle_dues': {
        const retailer = await engine.settleRetailerDues(
          body.room_number,
          body.amount_inr !== undefined ? Number(body.amount_inr) : undefined
        );
        return NextResponse.json({ retailer });
      }
      case 'set_closed_until': {
        const retailer = await engine.setRetailerClosedUntil(
          body.room_number,
          body.closed_until ?? null
        );
        return NextResponse.json({ retailer });
      }
      case 'clear_order_flag': {
        const order = await engine.clearOrderFlag(body.order_id);
        return NextResponse.json({ order });
      }
      case 'audit_product': {
        const product = await engine.auditProduct(body.product_id, {
          is_active: body.is_active,
          needs_admin_audit: body.needs_admin_audit,
          uniform_price_inr:
            body.uniform_price_inr !== undefined
              ? Number(body.uniform_price_inr)
              : undefined,
          category: body.category,
          name: body.name,
          image_url: body.image_url,
        });
        return NextResponse.json({ product });
      }
      case 'add_product': {
        const product = await engine.addProductForAudit({
          id: body.id,
          name: body.name,
          category: body.category,
          uniform_price_inr: Number(body.uniform_price_inr),
          is_active: body.is_active ?? true,
        });
        return NextResponse.json({ product }, { status: 201 });
      }
      case 'remove_product': {
        const product = await engine.removeProductByAdmin(body.product_id);
        return NextResponse.json({ product });
      }
      case 'block_retailer': {
        const retailer = await engine.setRetailerBlocked(
          body.room_number,
          true,
          body.reason
        );
        return NextResponse.json({ retailer });
      }
      case 'unblock_retailer': {
        const retailer = await engine.setRetailerBlocked(
          body.room_number,
          false
        );
        return NextResponse.json({ retailer });
      }
      case 'block_buyer': {
        const consumer = await engine.setConsumerBlocked(
          body.device_id,
          true,
          body.reason
        );
        return NextResponse.json({ consumer });
      }
      case 'unblock_buyer': {
        const consumer = await engine.setConsumerBlocked(
          body.device_id,
          false
        );
        return NextResponse.json({ consumer });
      }
      case 'admin_reassign_room': {
        const targetType =
          body.target_type === 'retailer'
            ? 'retailer'
            : body.target_type === 'consumer'
              ? 'consumer'
              : null;
        if (!targetType) {
          return NextResponse.json(
            {
              error: 'target_type must be retailer or consumer.',
              code: 'INVALID_INPUT',
            },
            { status: 400 }
          );
        }
        const result = await engine.adminReassignRoom({
          target_type: targetType,
          target_id: String(body.target_id ?? ''),
          new_room_number: String(body.new_room_number ?? ''),
          release_conflicting_consumer: Boolean(
            body.release_conflicting_consumer
          ),
        });
        return NextResponse.json(result);
      }
      case 'admin_release_consumer_room': {
        const consumer = await engine.adminReleaseConsumerRoom(
          String(body.device_id ?? '')
        );
        return NextResponse.json({ consumer });
      }
      case 'admin_save_account': {
        const targetType =
          body.target_type === 'retailer'
            ? 'retailer'
            : body.target_type === 'consumer'
              ? 'consumer'
              : null;
        if (!targetType) {
          return NextResponse.json(
            {
              error: 'target_type must be retailer or consumer.',
              code: 'INVALID_INPUT',
            },
            { status: 400 }
          );
        }
        const saved = await engine.adminSaveAccount({
          target_type: targetType,
          target_id: String(body.target_id ?? ''),
          new_room_number:
            typeof body.new_room_number === 'string'
              ? body.new_room_number
              : undefined,
          phone_number:
            body.phone_number === null
              ? null
              : typeof body.phone_number === 'string'
                ? body.phone_number
                : undefined,
          credit_balance_inr:
            body.credit_balance_inr !== undefined
              ? Number(body.credit_balance_inr)
              : undefined,
          unpaid_dues_inr:
            body.unpaid_dues_inr !== undefined
              ? Number(body.unpaid_dues_inr)
              : undefined,
          pin: typeof body.pin === 'string' ? body.pin : undefined,
          release_conflicting_consumer: Boolean(
            body.release_conflicting_consumer
          ),
        });
        return NextResponse.json(saved);
      }
      case 'approve_retailer_request': {
        const result = await engine.approveRetailerVerificationRequest(
          String(body.request_id ?? '')
        );
        return NextResponse.json(result);
      }
      case 'decline_retailer_request':
      case 'reject_retailer_request': {
        const result = await engine.declineRetailerVerificationRequest(
          String(body.request_id ?? '')
        );
        return NextResponse.json(result);
      }
      case 'update_spin_settings': {
        const spin_settings = await engine.updateSpinRewardSettings({
          reward_title: String(body.reward_title ?? ''),
          reward_description:
            typeof body.reward_description === 'string'
              ? body.reward_description
              : '',
          win_probability_pct: Number(body.win_probability_pct),
        });
        return NextResponse.json({ spin_settings });
      }
      case 'fulfill_spin_reward': {
        const spin_claim = await engine.fulfillSpinRewardClaim(
          String(body.claim_id ?? '')
        );
        return NextResponse.json({ spin_claim });
      }
      case 'add_sms_sender': {
        const rawPhone = String(body.phone_number ?? '');
        const sms_sender_numbers = await engine.addSmsSenderNumber({
          phone_number: rawPhone,
          label: typeof body.label === 'string' ? body.label : undefined,
          set_active: Boolean(body.set_active),
        });
        const tail = rawPhone.replace(/\D/g, '').slice(-10);
        const sender =
          sms_sender_numbers.find((s) =>
            tail ? s.phone_number.replace(/\D/g, '').endsWith(tail) : false
          ) ??
          sms_sender_numbers[sms_sender_numbers.length - 1] ??
          null;
        return NextResponse.json(
          { sender, sms_sender_numbers },
          { status: 201 }
        );
      }
      case 'set_active_sms_sender': {
        const sms_sender_numbers = await engine.setActiveSmsSenderNumber(
          String(body.phone_number ?? '')
        );
        return NextResponse.json({ sms_sender_numbers });
      }
      case 'remove_sms_sender': {
        const sms_sender_numbers = await engine.removeSmsSenderNumber(
          String(body.phone_number ?? '')
        );
        return NextResponse.json({ sms_sender_numbers });
      }
      case 'touch_all_open_retailers': {
        const adminData = await engine.getAdminDashboardData();
        for (const r of adminData.retailers) {
          if (r.is_open) {
            await engine.heartbeatRetailer(r.room_number);
          }
        }
        return NextResponse.json({ ok: true });
      }
      default:
        return NextResponse.json(
          { error: 'Unknown admin action.' },
          { status: 400 }
        );
    }
  } catch (err) {
    return jsonError(err);
  }
}
