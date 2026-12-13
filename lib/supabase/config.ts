const PLACEHOLDER_MARKERS = [
  'your-project-ref.supabase.co',
  'your-supabase-anon-key',
  'your-supabase-service-role-key',
];

function isSetAndReal(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return !PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker));
}

export function hasAnySupabaseEnv(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  );
}

export function isSupabaseConfigured(): boolean {
  return (
    isSetAndReal(process.env.NEXT_PUBLIC_SUPABASE_URL) &&
    isSetAndReal(process.env.SUPABASE_SERVICE_ROLE_KEY)
  );
}

export function isSupabaseBrowserConfigured(): boolean {
  return (
    isSetAndReal(process.env.NEXT_PUBLIC_SUPABASE_URL) &&
    isSetAndReal(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)
  );
}

export function assertValidSupabaseConfig(): void {
  if (hasAnySupabaseEnv() && !isSupabaseConfigured()) {
    throw new Error(
      'Incomplete Supabase configuration detected. Set valid NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local (in-memory fallback is disabled when Supabase env vars are partially or placeholder-configured).'
    );
  }
}
