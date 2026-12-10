import {
  createSeededRepository,
  HostelDropEngine,
  type EngineRepository,
} from '@/lib/engine';
import { isSupabaseConfigured } from '@/lib/supabase/config';
import { SupabaseHostelDropService } from '@/lib/supabase/service';

export type HostelDropBackend = HostelDropEngine | SupabaseHostelDropService;

declare global {
  var __hosteldropRepository: EngineRepository | undefined;
  var __hosteldropEngine: HostelDropEngine | undefined;
  var __hosteldropSupabaseService: SupabaseHostelDropService | undefined;
}

export function getEngine(): HostelDropBackend {
  if (isSupabaseConfigured()) {
    if (!globalThis.__hosteldropSupabaseService) {
      globalThis.__hosteldropSupabaseService = new SupabaseHostelDropService();
    }
    return globalThis.__hosteldropSupabaseService;
  }

  if (!globalThis.__hosteldropRepository) {
    globalThis.__hosteldropRepository = createSeededRepository();
  }
  if (!globalThis.__hosteldropEngine) {
    globalThis.__hosteldropEngine = new HostelDropEngine({
      repository: globalThis.__hosteldropRepository,
    });
  }
  return globalThis.__hosteldropEngine;
}
