import type { MetadataRoute } from 'next';

import { publicUrl } from '@/config/public-url';

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: publicUrl('/') }, { url: publicUrl('/reservar/hotel-lider') }];
}
