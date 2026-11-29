declare module 'jsqr' {
  interface QRCode { data: string; location: Record<string, { x: number; y: number }> }
  export default function jsQR(data: Uint8ClampedArray, width: number, height: number, options?: { inversionAttempts?: string }): QRCode | null;
}
