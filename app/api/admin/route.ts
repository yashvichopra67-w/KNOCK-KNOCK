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
    return NextResponse.json({
      ...data,
      server_time: new Date().toISOString(),
    });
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
