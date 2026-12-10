import { Suspense } from 'react';
import {
  isAdminKeyConfigured,
  isAdminCookieAuthenticated,
} from '@/lib/server/admin-auth';
import { AdminApp } from '@/components/AdminApp';

async function AdminGate() {
  const configured = isAdminKeyConfigured();
  const authenticated = configured
    ? await isAdminCookieAuthenticated()
    : false;

  return (
    <AdminApp
      configured={configured}
      initialAuthenticated={authenticated}
    />
  );
}

export default function AdminPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[var(--hd-bg)] text-sm font-semibold text-[var(--hd-text-secondary)]">
          Checking admin session...
        </div>
      }
    >
      <AdminGate />
    </Suspense>
  );
}
