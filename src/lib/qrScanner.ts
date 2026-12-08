import jsQR from 'jsqr';

type BarcodeDetectorLike = {
  detect: (source: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>;
};

type BarcodeDetectorConstructorLike = {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
};

function resolveJsQr(): typeof jsQR {
  if (typeof jsQR === 'function') return jsQR;
  const mod = jsQR as unknown as { default?: typeof jsQR };
  if (typeof mod?.default === 'function') return mod.default;
  throw new Error('jsQR decoder unavailable');
}

export function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  if (!width || !height || data.length < width * height * 4) return null;
  const decoder = resolveJsQr();
  const result = decoder(data, width, height, {
    inversionAttempts: 'attemptBoth',
  });
  const text = result?.data?.trim();
  return text ? text : null;
}

function getSourceDimensions(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
): { width: number; height: number } {
  if (source instanceof HTMLVideoElement) {
    return { width: source.videoWidth, height: source.videoHeight };
  }
  if (source instanceof HTMLImageElement) {
    return { width: source.naturalWidth || source.width, height: source.naturalHeight || source.height };
  }
  return { width: source.width, height: source.height };
}

function tryJsQrOnCanvas(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  cropCenter: boolean,
): string | null {
  const { width: srcW, height: srcH } = getSourceDimensions(source);
  if (srcW <= 0 || srcH <= 0) return null;

  const sx = cropCenter ? Math.round(srcW * 0.175) : 0;
  const sy = cropCenter ? Math.round(srcH * 0.175) : 0;
  const sw = cropCenter ? Math.max(1, Math.round(srcW * 0.65)) : srcW;
  const sh = cropCenter ? Math.max(1, Math.round(srcH * 0.65)) : srcH;

  const maxSide = 1024;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const dstW = Math.max(1, Math.round(sw * scale));
  const dstH = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = dstW;
  canvas.height = dstH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dstW, dstH);
  const imageData = ctx.getImageData(0, 0, dstW, dstH);
  return decodeQrFromImageData(imageData.data, dstW, dstH);
}

export async function decodeQrFromSource(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  options?: { tryCenterCrop?: boolean },
): Promise<string | null> {
  const { width, height } = getSourceDimensions(source);
  if (width <= 0 || height <= 0) return null;

  const Detector = (globalThis as { BarcodeDetector?: BarcodeDetectorConstructorLike }).BarcodeDetector;
  if (typeof Detector === 'function') {
    try {
      const supported =
        typeof Detector.getSupportedFormats === 'function'
          ? await Detector.getSupportedFormats()
          : ['qr_code'];
      if (supported.includes('qr_code')) {
        const detector = new Detector({ formats: ['qr_code'] });
        const hits = await detector.detect(source);
        const match = hits.find((h) => Boolean(h?.rawValue?.trim()));
        if (match?.rawValue?.trim()) {
          return match.rawValue.trim();
        }
      }
    } catch {
      // Fall back cleanly to jsQR canvas decoding
    }
  }

  const fullHit = tryJsQrOnCanvas(source, false);
  if (fullHit) return fullHit;

  if (options?.tryCenterCrop) {
    return tryJsQrOnCanvas(source, true);
  }
  return null;
}

export async function decodeQrFromFile(file: File): Promise<string | null> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法读取所选照片'));
      el.src = objectUrl;
    });
    return await decodeQrFromSource(img, { tryCenterCrop: true });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
