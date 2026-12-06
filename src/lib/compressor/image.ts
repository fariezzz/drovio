import sharp from 'sharp';
import path from 'path';
import type { ImageCompressionOptions } from './types';

export async function compressImage(
  inputBuffer: Buffer,
  filename: string,
  options: ImageCompressionOptions
): Promise<{ buffer: Buffer; outputFilename: string; mimeType: string }> {
  const metadata = await sharp(inputBuffer).metadata();

  const originalExt = path.extname(filename).toLowerCase().replace('.', '');
  const targetFormat =
    options.format && options.format !== 'original' ? options.format : originalExt;

  const baseName = path.basename(filename, path.extname(filename));

  // GIF animasi dikembalikan apa adanya agar frame animasi tidak rusak
  if (targetFormat === 'gif' && (metadata.pages || 1) > 1) {
    return {
      buffer: inputBuffer,
      outputFilename: `${baseName}-terkompresi.gif`,
      mimeType: 'image/gif',
    };
  }

  // Terapkan auto-orientasi EXIF (.rotate()) sebelum resize atau pembersihan EXIF
  // agar foto potret dari kamera HP (iPhone/Android) tidak keluar miring 90 derajat.
  let pipeline = sharp(inputBuffer).rotate();

  // Hitung dimensi pasca-rotasi EXIF (orientasi 5..8 menukar lebar dan tinggi)
  const isSwapped =
    typeof metadata.orientation === 'number' &&
    metadata.orientation >= 5 &&
    metadata.orientation <= 8;
  const orientedWidth = isSwapped ? metadata.height : metadata.width;
  const orientedHeight = isSwapped ? metadata.width : metadata.height;

  if (options.resizePercent && options.resizePercent < 100 && orientedWidth && orientedHeight) {
    const scale = options.resizePercent / 100;
    const newWidth = Math.max(1, Math.round(orientedWidth * scale));
    const newHeight = Math.max(1, Math.round(orientedHeight * scale));
    pipeline = pipeline.resize(newWidth, newHeight, {
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  // Jika pengguna memilih mempertahankan metadata, sertakan kembali (orientation otomatis dinormalkan)
  if (options.stripMetadata === false) {
    pipeline = pipeline.withMetadata();
  }

  const qualityMap = {
    low: { jpeg: 82, webp: 80, pngQuality: 85, avif: 70 },
    medium: { jpeg: 65, webp: 60, pngQuality: 70, avif: 55 },
    high: { jpeg: 45, webp: 40, pngQuality: 50, avif: 40 },
  };

  const currentQuality = qualityMap[options.level || 'medium'];

  switch (targetFormat) {
    case 'webp':
      pipeline = pipeline.webp({
        quality: currentQuality.webp,
        effort: 5,
      });
      return {
        buffer: await pipeline.toBuffer(),
        outputFilename: `${baseName}-terkompresi.webp`,
        mimeType: 'image/webp',
      };

    case 'png':
      pipeline = pipeline.png({
        compressionLevel: 9,
        palette: true,
        quality: currentQuality.pngQuality,
        effort: 8,
      });
      return {
        buffer: await pipeline.toBuffer(),
        outputFilename: `${baseName}-terkompresi.png`,
        mimeType: 'image/png',
      };

    case 'avif':
      pipeline = pipeline.avif({
        quality: currentQuality.avif,
        effort: 5,
      });
      return {
        buffer: await pipeline.toBuffer(),
        outputFilename: `${baseName}-terkompresi.avif`,
        mimeType: 'image/avif',
      };

    case 'tiff':
    case 'tif':
      pipeline = pipeline.tiff({
        compression: 'lzw',
        quality: currentQuality.pngQuality,
      });
      return {
        buffer: await pipeline.toBuffer(),
        outputFilename: `${baseName}-terkompresi.tiff`,
        mimeType: 'image/tiff',
      };

    case 'gif':
      pipeline = pipeline.gif();
      return {
        buffer: await pipeline.toBuffer(),
        outputFilename: `${baseName}-terkompresi.gif`,
        mimeType: 'image/gif',
      };

    case 'bmp':
      return {
        buffer: inputBuffer,
        outputFilename: `${baseName}-terkompresi.bmp`,
        mimeType: 'image/bmp',
      };

    case 'jpeg':
    case 'jpg':
    default:
      // Flatten transparansi (PNG/WebP ber-alpha) ke latar putih bersih sebelum encoding JPEG
      pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({
        quality: currentQuality.jpeg,
        mozjpeg: true,
        chromaSubsampling: '4:2:0',
      });
      return {
        buffer: await pipeline.toBuffer(),
        outputFilename: `${baseName}-terkompresi.jpg`,
        mimeType: 'image/jpeg',
      };
  }
}
