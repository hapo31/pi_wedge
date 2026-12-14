export const PRINTER_PROFILES = {
  'a1-mini-0.4': { name: 'Bambu Lab A1 mini', size: 180, amsUnits: 1, amsLite: true },
  'p2s-0.4': { name: 'Bambu Lab P2S', size: 256, amsUnits: 4, amsLite: false },
} as const;
export type PrinterProfile = keyof typeof PRINTER_PROFILES;
export const PRINTER_PROFILE_IDS = Object.keys(PRINTER_PROFILES) as PrinterProfile[];
