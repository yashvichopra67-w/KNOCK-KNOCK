import { createClient } from '@supabase/supabase-js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDemoSeedData } from '../lib/engine/seed';

function loadDotEnvIfPresent() {
  for (const filename of ['.env.local', '.env']) {
    const filePath = resolve(process.cwd(), filename);
    if (!existsSync(filePath)) continue;
    const raw = readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

async function main() {
  loadDotEnvIfPresent();

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    console.error(
      'Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.'
    );
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const seed = createDemoSeedData(new Date().toISOString());

  console.log(`Seeding ${seed.products.length} master catalog products...`);
  const { error: prodError } = await supabase
    .from('products')
    .upsert(seed.products, { onConflict: 'id' });
  if (prodError) {
    throw new Error(`Failed seeding products: ${prodError.message}`);
  }

  console.log(`Seeding ${seed.retailers.length} demo retailers...`);
  const { error: retError } = await supabase
    .from('retailers')
    .upsert(seed.retailers, { onConflict: 'room_number' });
  if (retError) {
    throw new Error(`Failed seeding retailers: ${retError.message}`);
  }

  console.log(
    `Seeding ${seed.credentials.length} bcrypt-hashed retailer credentials...`
  );
  const { error: credError } = await supabase
    .from('retailer_credentials')
    .upsert(seed.credentials, { onConflict: 'room_number' });
  if (credError) {
    throw new Error(`Failed seeding credentials: ${credError.message}`);
  }

  console.log(`Seeding ${seed.stock.length} retailer_stock rows...`);
  const { error: stockError } = await supabase
    .from('retailer_stock')
    .upsert(seed.stock, { onConflict: 'retailer_room,product_id' });
  if (stockError) {
    throw new Error(`Failed seeding stock: ${stockError.message}`);
  }

  console.log(
    `Seeding ${seed.smsSenderNumbers.length} sms_sender_numbers rows...`
  );
  const { error: smsError } = await supabase
    .from('sms_sender_numbers')
    .upsert(seed.smsSenderNumbers, { onConflict: 'phone_number' });
  if (smsError) {
    throw new Error(`Failed seeding sms_sender_numbers: ${smsError.message}`);
  }

  // Ensure product-images storage bucket exists
  const { data: buckets } = await supabase.storage.listBuckets();
  const hasBucket = (buckets ?? []).some((b) => b.id === 'product-images');
  if (!hasBucket) {
    const { error: bucketErr } = await supabase.storage.createBucket(
      'product-images',
      {
        public: true,
        fileSizeLimit: 2 * 1024 * 1024,
        allowedMimeTypes: [
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/svg+xml',
        ],
      }
    );
    if (bucketErr) {
      console.warn(`Warning creating storage bucket: ${bucketErr.message}`);
    } else {
      console.log('Created public Storage bucket: product-images');
    }
  }

  console.log('HostelDrop Supabase demo seed complete!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
