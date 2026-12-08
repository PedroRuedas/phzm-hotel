/** URLs públicas de SEO independem das credenciais de banco e autenticação. */
export function publicUrl(path: string): string {
  const fallback = 'http://localhost:3000';
  try {
    const base = new URL(process.env.APP_URL?.trim() || fallback);
    if (['http:', 'https:'].includes(base.protocol) && !base.username && !base.password) {
      return new URL(path, base).href;
    }
  } catch {
    // APP_URL ausente ou inválida em ambientes locais ou de build.
  }
  return new URL(path, fallback).href;
}
