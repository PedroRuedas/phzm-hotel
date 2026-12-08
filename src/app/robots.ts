import type { MetadataRoute } from 'next';

import { publicUrl } from '@/config/public-url';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      disallow: ['/api/', '/painel/', '/entrar/', '/entrar$', '/convite/'],
    },
    sitemap: publicUrl('/sitemap.xml'),
  };
}
