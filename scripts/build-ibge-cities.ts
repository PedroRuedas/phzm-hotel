import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Uso: `pnpm exec tsx scripts/build-ibge-cities.ts`. Baixa os municípios da API pública do IBGE
 * e grava `public/data/ibge-municipios.json` no formato compacto `[{ c, n, uf }]` (código IBGE de
 * 7 dígitos, nome e UF), ordenado por nome. O arquivo é versionado: a ficha do hóspede carrega
 * só ele (fetch no cliente), nunca no bundle. Rode de novo quando o IBGE mudar a lista.
 */
const SOURCE = 'https://servicodados.ibge.gov.br/api/v1/localidades/municipios';
const OUTPUT = path.resolve(__dirname, '../public/data/ibge-municipios.json');

interface IbgeMunicipio {
  id: number;
  nome: string;
  microrregiao?: { mesorregiao?: { UF?: { sigla?: string } } } | null;
  'regiao-imediata'?: { 'regiao-intermediaria'?: { UF?: { sigla?: string } } } | null;
}

export interface City {
  c: string;
  n: string;
  uf: string;
}

function ufOf(m: IbgeMunicipio): string {
  const uf =
    m.microrregiao?.mesorregiao?.UF?.sigla ??
    m['regiao-imediata']?.['regiao-intermediaria']?.UF?.sigla;
  if (!uf || !/^[A-Z]{2}$/.test(uf)) throw new Error(`Município ${m.id} sem UF.`);
  return uf;
}

async function main(): Promise<void> {
  const res = await fetch(SOURCE, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`IBGE respondeu ${res.status}.`);
  const data = (await res.json()) as IbgeMunicipio[];
  const cities: City[] = data
    .map((m) => ({ c: String(m.id), n: m.nome, uf: ufOf(m) }))
    .sort((a, b) => a.n.localeCompare(b.n, 'pt-BR') || a.uf.localeCompare(b.uf));
  if (cities.length < 5000) throw new Error(`Lista curta demais: ${cities.length} municípios.`);
  for (const city of cities) {
    if (!/^\d{7}$/.test(city.c)) throw new Error(`Código IBGE inválido: ${city.c}.`);
  }
  await mkdir(path.dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, `${JSON.stringify(cities)}\n`, 'utf8');
  console.log(`${cities.length} municípios gravados em ${OUTPUT}.`);
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
