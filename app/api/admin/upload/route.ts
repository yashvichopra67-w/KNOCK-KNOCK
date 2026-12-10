import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { isAdminRequestAuthorized } from '@/lib/server/admin-auth';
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
  const auth = isAdminRequestAuthorized(req);
  if (!auth.authorized) {
    return NextResponse.json(
      {
        error: auth.configured
          ? 'Admin authentication required.'
          : 'ADMIN_ACCESS_KEY is not configured on the server.',
      },
      { status: auth.configured ? 401 : 503 }
    );
  }

  try {
    const formData = await req.formData();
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

    const engine = getEngine();
    if (engine instanceof SupabaseHostelDropService) {
      const product = await engine.uploadProductImage(productId, file);
      return NextResponse.json({ product });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const dataUrl = `data:${file.type};base64,${buffer.toString('base64')}`;

    const product = await engine.auditProduct(productId, {
      image_url: dataUrl,
    });

    return NextResponse.json({ product });
  } catch (err) {
    return jsonError(err);
  }
}
