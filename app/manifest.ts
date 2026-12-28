import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/staff',
    name: 'Everytime Creamery POS',
    short_name: 'Creamery POS',
    description:
      'Artisan Gelato point-of-sale counter terminal with offline-first recovery',
    start_url: '/staff',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#F9F7DC',
    theme_color: '#C43C1E',
    categories: ['business', 'finance', 'productivity'],
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/icons/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
    ],
  };
}
