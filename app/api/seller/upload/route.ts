import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';
import { SupabaseHostelDropService } from '@/lib/supabase/service';

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);
const MAX_UPLOAD_BYTES = 1024 * 1024 * 2; // 2 MB

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const claimedRoom = formData.get('room_number');
    const roomNumber = await requireAuthenticatedRetailerRoom(
      req,
      typeof claimedRoom === 'string' ? claimedRoom : undefined
    );

    const productId = String(formData.get('product_id') ?? '').trim();
    const file = formData.get('file');

    if (!productId) {
      return NextResponse.json(
        { error: 'product_id is required.' },
        { status: 400 }
      );
    }
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: 'Image file is required.' },
        { status: 400 }
      );
    }
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      return NextResponse.json(
        { error: 'Unsupported image format. Use PNG, JPG, WebP, GIF, or SVG.' },
        { status: 400 }
      );
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: 'Image must be 2 MB or smaller.' },
        { status: 400 }
      );
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const engine = getEngine();

    if (engine instanceof SupabaseHostelDropService) {
      const stock = await engine.uploadRetailerListingImage(
        roomNumber,
        productId,
        bytes,
        file.type
      );
      return NextResponse.json({ stock });
    }

    const dataUrl = `data:${file.type};base64,${bytes.toString('base64')}`;
    const dash = await engine.getSellerDashboardData(roomNumber);
    const currentItem = dash.products.find((p) => p.id === productId);
    const stock = await engine.updateRetailerStock(
      roomNumber,
      productId,
      currentItem?.quantity ?? 0,
      { image_url: dataUrl }
    );
    return NextResponse.json({ stock });
  } catch (err) {
    return jsonError(err);
  }
}
