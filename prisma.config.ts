import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    // Migrations rodam sempre como owner; a aplicação usa DATABASE_URL (papel phzm_web).
    // 'prisma generate' (postinstall) não conecta; o fallback evita falhar sem a variável.
    url: process.env.DATABASE_URL_OWNER ?? 'postgresql://owner@localhost:5432/unset',
    // Só o `db:drift` usa: o diff de uma pasta de migrations precisa de um banco descartável.
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
