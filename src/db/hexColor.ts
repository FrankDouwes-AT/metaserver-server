import type { RgbColor } from '../types';

/** An order's `#rrggbb` colour as an RgbColor (8-bit channels widened to 16), or undefined for none / not a hex colour. */
export function hexRgbColor(hex: string): RgbColor | undefined {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return undefined;
  const channel = (offset: number): number => parseInt(hex.slice(offset, offset + 2), 16) * 257;
  return { red: channel(1), green: channel(3), blue: channel(5), flags: 0 };
}
