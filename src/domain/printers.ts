export const PRINTER_PROFILES = {
  'a1-mini-0.4': { name: 'Bambu Lab A1 mini', size: 180 },
  'p2s-0.4': { name: 'Bambu Lab P2S', size: 256 },
} as const;
export type PrinterProfile = keyof typeof PRINTER_PROFILES;
