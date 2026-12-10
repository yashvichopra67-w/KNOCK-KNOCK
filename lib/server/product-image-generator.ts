import type { Product, ProductCategory } from '@/lib/engine/types';
import { getProductVisual } from '@/lib/product-visuals';

export type ProductImageStyle = 'vibrant' | 'midnight' | 'minimal' | 'pop';

export interface GeneratedProductImageResult {
  buffer: Buffer;
  contentType: string;
  dataUrl: string;
  provider: 'gemini' | 'openai' | 'fallback-svg';
  usedFallback: boolean;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface StylePalette {
  bgStart: string;
  bgEnd: string;
  accent: string;
  badgeBg: string;
  badgeText: string;
  titleColor: string;
  subColor: string;
  glow: string;
}

const CATEGORY_DEFAULT_PALETTE: Record<
  ProductCategory,
  { bgStart: string; bgEnd: string; accent: string }
> = {
  noodles: { bgStart: '#FDE68A', bgEnd: '#F59E0B', accent: '#B45309' },
  snacks: { bgStart: '#FED7AA', bgEnd: '#FB923C', accent: '#9A3412' },
  drinks: { bgStart: '#A5F3FC', bgEnd: '#06B6D4', accent: '#0E7490' },
  stationery: { bgStart: '#C7D2FE', bgEnd: '#6366F1', accent: '#3730A3' },
};

function resolvePalette(
  category: ProductCategory,
  style: ProductImageStyle,
  prompt: string
): StylePalette {
  const lower = prompt.toLowerCase();
  const base = CATEGORY_DEFAULT_PALETTE[category] ?? CATEGORY_DEFAULT_PALETTE.snacks;

  let bgStart = base.bgStart;
  let bgEnd = base.bgEnd;
  let accent = base.accent;

  if (lower.includes('spicy') || lower.includes('chilli') || lower.includes('red')) {
    bgStart = '#FECACA';
    bgEnd = '#EF4444';
    accent = '#991B1B';
  } else if (lower.includes('choco') || lower.includes('cocoa') || lower.includes('brown')) {
    bgStart = '#FDE68A';
    bgEnd = '#78350F';
    accent = '#451A03';
  } else if (lower.includes('mint') || lower.includes('green') || lower.includes('lime')) {
    bgStart = '#BBF7D0';
    bgEnd = '#10B981';
    accent = '#065F46';
  } else if (lower.includes('berry') || lower.includes('purple') || lower.includes('grape')) {
    bgStart = '#E9D5FF';
    bgEnd = '#9333EA';
    accent = '#581C87';
  }

  if (style === 'midnight') {
    return {
      bgStart: '#0B1120',
      bgEnd: '#1E293B',
      accent: '#06B6D4',
      badgeBg: '#06B6D4',
      badgeText: '#0B1120',
      titleColor: '#F1F5F9',
      subColor: '#94A3B8',
      glow: 'rgba(6,182,212,0.35)',
    };
  }

  if (style === 'minimal') {
    return {
      bgStart: '#FFFFFF',
      bgEnd: '#F1F5F9',
      accent,
      badgeBg: '#1C1C1C',
      badgeText: '#F8CB46',
      titleColor: '#1C1C1C',
      subColor: '#475569',
      glow: 'rgba(15,23,42,0.08)',
    };
  }

  if (style === 'pop') {
    return {
      bgStart: '#F8CB46',
      bgEnd: '#F59E0B',
      accent: '#0C831F',
      badgeBg: '#0C831F',
      badgeText: '#FFFFFF',
      titleColor: '#1C1C1C',
      subColor: '#3F2E00',
      glow: 'rgba(12,131,31,0.25)',
    };
  }

  return {
    bgStart,
    bgEnd,
    accent,
    badgeBg: '#1C1C1C',
    badgeText: '#F8CB46',
    titleColor: '#1C1C1C',
    subColor: '#1E293B',
    glow: 'rgba(255,255,255,0.45)',
  };
}

export function generateProductImageSvg(options: {
  product: Pick<Product, 'id' | 'name' | 'category' | 'icon_key' | 'uniform_price_inr'>;
  prompt: string;
  style?: ProductImageStyle;
}): string {
  const style: ProductImageStyle = options.style ?? 'vibrant';
  const promptText = options.prompt.trim() || `${options.product.name} ${options.product.category}`;
  const visual = getProductVisual(options.product.category, options.product.icon_key);
  const palette = resolvePalette(options.product.category, style, promptText);

  const safeName = escapeXml(
    options.product.name.length > 26
      ? `${options.product.name.slice(0, 24)}…`
      : options.product.name
  );
  const safeCategory = escapeXml(visual.label.toUpperCase());
  const safePrompt = escapeXml(
    promptText.length > 44 ? `${promptText.slice(0, 42)}…` : promptText
  );

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.bgStart}"/>
      <stop offset="100%" stop-color="${palette.bgEnd}"/>
    </linearGradient>
    <radialGradient id="spot" cx="50%" cy="46%" r="50%">
      <stop offset="0%" stop-color="${palette.glow}"/>
      <stop offset="100%" stop-color="rgba(0,0,0,0)"/>
    </radialGradient>
  </defs>
  <rect width="480" height="320" rx="24" fill="url(#bg)"/>
  <circle cx="385" cy="60" r="95" fill="${palette.accent}" opacity="0.14"/>
  <circle cx="85" cy="270" r="85" fill="${palette.accent}" opacity="0.12"/>
  <ellipse cx="240" cy="148" rx="140" ry="105" fill="url(#spot)"/>

  <rect x="24" y="22" width="112" height="28" rx="14" fill="${palette.badgeBg}"/>
  <text x="80" y="40" text-anchor="middle" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="12" font-weight="800" letter-spacing="1" fill="${palette.badgeText}">${safeCategory}</text>

  <rect x="376" y="22" width="80" height="28" rx="14" fill="${palette.accent}"/>
  <text x="416" y="41" text-anchor="middle" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="14" font-weight="900" fill="#FFFFFF">₹${options.product.uniform_price_inr}</text>

  <circle cx="240" cy="145" r="70" fill="rgba(255,255,255,0.28)" stroke="${palette.accent}" stroke-opacity="0.25" stroke-width="2"/>
  <text x="240" y="170" text-anchor="middle" font-size="84">${visual.emoji}</text>

  <text x="240" y="252" text-anchor="middle" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="22" font-weight="900" fill="${palette.titleColor}">${safeName}</text>
  <text x="240" y="280" text-anchor="middle" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="12" font-weight="600" fill="${palette.subColor}">${safePrompt}</text>
</svg>`;
}

export function generateProductImageDataUrl(options: {
  product: Pick<Product, 'id' | 'name' | 'category' | 'icon_key' | 'uniform_price_inr'>;
  prompt: string;
  style?: ProductImageStyle;
}): string {
  const svg = generateProductImageSvg(options);
  const base64 = Buffer.from(svg, 'utf8').toString('base64');
  return `data:image/svg+xml;base64,${base64}`;
}

function buildProviderPrompt(options: {
  product: Pick<Product, 'name' | 'category'>;
  prompt: string;
  style: ProductImageStyle;
}): string {
  const styleHint: Record<ProductImageStyle, string> = {
    vibrant: 'bright clean studio lighting, vibrant quick-commerce packshot',
    midnight: 'sleek dark studio background with subtle cyan rim lighting',
    minimal: 'minimalist crisp white e-commerce studio packshot',
    pop: 'bold yellow and green pop-art quick-commerce product photography',
  };
  const base = options.prompt.trim() || `${options.product.name} (${options.product.category})`;
  return `Commercial e-commerce product photo of ${options.product.name}. ${base}. Style: ${styleHint[options.style]}. Centered framing, no text overlay, no watermark.`;
}

async function tryGeminiImagen(
  fullPrompt: string,
  apiKey: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  try {
    const model =
      process.env.GEMINI_IMAGE_MODEL?.trim() || 'imagen-3.0-generate-002';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:predict`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        instances: [{ prompt: fullPrompt }],
        parameters: { sampleCount: 1, aspectRatio: '4:3' },
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      predictions?: Array<{
        bytesBase64Encoded?: string;
        mimeType?: string;
      }>;
    };
    const prediction = json.predictions?.[0];
    if (!prediction?.bytesBase64Encoded) return null;
    const contentType = prediction.mimeType || 'image/png';
    return {
      buffer: Buffer.from(prediction.bytesBase64Encoded, 'base64'),
      contentType,
    };
  } catch {
    return null;
  }
}

async function tryOpenAiImage(
  fullPrompt: string,
  apiKey: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  try {
    const model = process.env.OPENAI_IMAGE_MODEL?.trim() || 'gpt-image-1';
    const res = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        prompt: fullPrompt,
        size: '1024x1024',
        response_format: 'b64_json',
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: Array<{ b64_json?: string }>;
    };
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) return null;
    return {
      buffer: Buffer.from(b64, 'base64'),
      contentType: 'image/png',
    };
  } catch {
    return null;
  }
}

/**
 * Generates product media using the configured image generation provider
 * (GEMINI_API_KEY / GOOGLE_API_KEY or OPENAI_API_KEY) when available,
 * gracefully falling back to deterministic SVG packshot artwork otherwise.
 */
export async function generateProductImageAsset(options: {
  product: Pick<Product, 'id' | 'name' | 'category' | 'icon_key' | 'uniform_price_inr'>;
  prompt: string;
  style?: ProductImageStyle;
}): Promise<GeneratedProductImageResult> {
  const style: ProductImageStyle = options.style ?? 'vibrant';
  const fullPrompt = buildProviderPrompt({
    product: options.product,
    prompt: options.prompt,
    style,
  });

  const geminiKey =
    process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
  if (geminiKey) {
    const generated = await tryGeminiImagen(fullPrompt, geminiKey);
    if (generated) {
      return {
        buffer: generated.buffer,
        contentType: generated.contentType,
        dataUrl: `data:${generated.contentType};base64,${generated.buffer.toString('base64')}`,
        provider: 'gemini',
        usedFallback: false,
      };
    }
  }

  const openAiKey = process.env.OPENAI_API_KEY?.trim();
  if (openAiKey) {
    const generated = await tryOpenAiImage(fullPrompt, openAiKey);
    if (generated) {
      return {
        buffer: generated.buffer,
        contentType: generated.contentType,
        dataUrl: `data:${generated.contentType};base64,${generated.buffer.toString('base64')}`,
        provider: 'openai',
        usedFallback: false,
      };
    }
  }

  const svg = generateProductImageSvg({ ...options, style });
  const buffer = Buffer.from(svg, 'utf8');
  return {
    buffer,
    contentType: 'image/svg+xml',
    dataUrl: `data:image/svg+xml;base64,${buffer.toString('base64')}`,
    provider: 'fallback-svg',
    usedFallback: true,
  };
}
