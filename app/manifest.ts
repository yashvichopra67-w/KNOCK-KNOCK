import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'KNOCK-KNOCK — Late-Night Hostel Quick Commerce',
    short_name: 'KNOCK-KNOCK',
    description:
      'Room-to-room hostel quick-commerce for noodles, snacks, drinks, and stationery.',
    start_url: '/',
    display: 'standalone',
    background_color: '#F7F8FA',
    theme_color: '#F8CB46',
    orientation: 'portrait',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
