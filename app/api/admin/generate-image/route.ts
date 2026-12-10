import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { isAdminRequestAuthorized } from '@/lib/server/admin-auth';
import {
  generateProductImageAsset,
  type ProductImageStyle,
} from '@/lib/server/product-image-generator';
import { SupabaseHostelDropService } from '@/lib/supabase/service';

const VALID_STYLES = new Set<ProductImageStyle>([
  'vibrant',
  'midnight',
  'minimal',
  'pop',
]);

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
    const body = (await req.json()) as {
      product_id?: unknown;
      prompt?: unknown;
      style?: unknown;
    };
    const productId = String(body.product_id ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    const styleRaw = String(body.style ?? 'vibrant').trim() as ProductImageStyle;
    const style: ProductImageStyle = VALID_STYLES.has(styleRaw)
      ? styleRaw
      : 'vibrant';

    if (!productId) {
      return NextResponse.json(
        { error: 'product_id is required.' },
        { status: 400 }
      );
    }

    const engine = getEngine();
    const adminData = await engine.getAdminDashboardData();
    const existing = adminData.products.find((p) => p.id === productId);
    if (!existing) {
      return NextResponse.json(
        { error: 'Product not found.' },
        { status: 404 }
      );
    }

    const generated = await generateProductImageAsset({
      product: existing,
      prompt: prompt || `${existing.name} ${existing.category} snack pack`,
      style,
    });

    const product =
      engine instanceof SupabaseHostelDropService
        ? await engine.uploadProductImageBytes(
            productId,
            generated.buffer,
            generated.contentType
          )
        : await engine.auditProduct(productId, {
            image_url: generated.dataUrl,
          });

    return NextResponse.json({
      product,
      image_url: product.image_url,
      provider: generated.provider,
      used_fallback: generated.usedFallback,
    });
  } catch (err) {
    return jsonError(err);
  }
}
