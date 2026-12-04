-- Marca por hotel: chave do registro em src/brands. Nullable e sem CHECK, porque o registro
-- vive no código (uma marca removida cai no tema padrão em vez de quebrar). O RLS de `tenant`
-- não muda. O único escritor é o script `brand:set`.
ALTER TABLE "tenant" ADD COLUMN "brand_key" TEXT;
