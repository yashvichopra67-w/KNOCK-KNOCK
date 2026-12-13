import {
  EngineError,
  HostelDropEngine,
  InMemoryRepository,
  type EngineRepository,
} from '@/lib/engine';
import {
  assertValidSupabaseConfig,
  isSupabaseConfigured,
} from '@/lib/supabase/config';
import { SupabaseHostelDropService } from '@/lib/supabase/service';

export type HostelDropBackend = HostelDropEngine | SupabaseHostelDropService;

declare global {
  var __hosteldropRepository: EngineRepository | undefined;
  var __hosteldropEngine: HostelDropEngine | undefined;
  var __hosteldropSupabaseService: SupabaseHostelDropService | undefined;
}

export function isUsingSupabaseBackend(): boolean {
  assertValidSupabaseConfig();
  return isSupabaseConfigured();
}

export function getEngine(): HostelDropBackend {
  assertValidSupabaseConfig();

  if (isSupabaseConfigured()) {
    // Never retain or fall back to temporary in-memory stores once Supabase is configured.
    globalThis.__hosteldropRepository = undefined;
    globalThis.__hosteldropEngine = undefined;
    if (!globalThis.__hosteldropSupabaseService) {
      globalThis.__hosteldropSupabaseService = new SupabaseHostelDropService();
    }
    return globalThis.__hosteldropSupabaseService;
  }

  if (
    process.env.NODE_ENV !== 'test' &&
    process.env.ALLOW_IN_MEMORY_FALLBACK !== 'true'
  ) {
    throw new EngineError(
      'NOT_CONFIGURED',
      'Supabase credentials (NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY) are not configured in .env.local. Auto-seeding and silent in-memory fallback are disabled so updates are never lost on restart.'
    );
  }

  if (!globalThis.__hosteldropRepository) {
    globalThis.__hosteldropRepository = new InMemoryRepository();
  }
  if (!globalThis.__hosteldropEngine) {
    globalThis.__hosteldropEngine = new HostelDropEngine({
      repository: globalThis.__hosteldropRepository,
    });
  }
  return globalThis.__hosteldropEngine;
}
