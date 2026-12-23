/**
 * Prepara a foto do documento antes do envio (§5.1.3): imagens acima de 2,5 MB ou com o lado
 * maior acima de 2.400 px são redesenhadas num canvas como JPEG qualidade 0,85, com o lado maior
 * em até 2.400 px (fotos de celular ficam legíveis e o envio funciona em 4G). PDF vai como está.
 * Se o navegador não conseguir abrir a imagem, vai o arquivo original e o servidor decide.
 */
export const RESIZE_ABOVE_BYTES = 2.5 * 1024 * 1024;
export const MAX_SIDE_PX = 2400;
const JPEG_QUALITY = 0.85;

export function targetSize(
  width: number,
  height: number,
  max = MAX_SIDE_PX,
): { width: number; height: number } {
  const longer = Math.max(width, height);
  if (longer <= max) return { width, height };
  const scale = max / longer;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export async function prepareUpload(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/')) return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  try {
    const longer = Math.max(bitmap.width, bitmap.height);
    if (file.size <= RESIZE_ABOVE_BYTES && longer <= MAX_SIDE_PX) return file;
    const { width, height } = targetSize(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return file;
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY),
    );
    return blob ?? file;
  } finally {
    bitmap.close();
  }
}
