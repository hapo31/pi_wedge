import { PrinterStatusSchema } from '../domain/schemas.js';
import type { PrinterStatus } from '../domain/schemas.js';
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function integer(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function amsBits(value: unknown) {
  if (typeof value !== 'string') return integer(value);
  if (!/^[0-9a-f]{1,16}$/i.test(value)) return null;
  return Number(BigInt('0x' + value) & 0xffffn);
}
function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 40) : null;
}
/** Only expose standard AMS trays; identifiers, RFID and transport details stay private. */
export function parsePrinterStatus(print: Record<string, unknown>, unitCount = 1): PrinterStatus {
  const ams = object(print.ams),
    units = Array.isArray(ams.ams) ? ams.ams.map(object) : [];
  const standard = units.filter((u) => (integer(u.id) ?? unitCount) < unitCount);
  const exists = amsBits(ams.ams_exist_bits),
    occupied = amsBits(ams.tray_exist_bits),
    mask = (1 << unitCount) - 1;
  const connected = exists !== null ? (exists & mask) !== 0 : standard.length ? true : null;
  const now = integer(ams.tray_now),
    currentSlot = now !== null && now < unitCount * 4 ? now : null;
  const slots =
    connected === true
      ? Array.from({ length: unitCount }, (_, unitId) => unitId).flatMap((unitId) => {
          const unit = standard.find((u) => integer(u.id) === unitId);
          if (exists === null ? !unit : !(exists & (1 << unitId))) return [];
          const trays = Array.isArray(unit?.tray) ? unit.tray.map(object) : [];
          return Array.from({ length: 4 }, (_, trayId) => {
            const slot = unitId * 4 + trayId;
            const tray = trays.find((t) => integer(t.id) === trayId) ?? {};
            const rawColor = text(tray.tray_color),
              remain = integer(tray.remain);
            return {
              slot,
              present: occupied !== null ? (occupied & (1 << slot)) !== 0 : null,
              material: text(tray.tray_type),
              color:
                rawColor && /^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(rawColor)
                  ? `#${rawColor.slice(0, 6).toUpperCase()}`
                  : null,
              remainingPercent: remain !== null && remain <= 100 ? remain : null,
              active: currentSlot === slot,
            };
          });
        })
      : [];
  return PrinterStatusSchema.parse({
    observedAt: new Date().toISOString(),
    gcodeState: text(print.gcode_state),
    amsConnected: connected,
    currentSlot,
    externalSpoolActive: now === null ? null : now === 254,
    slots,
  });
}
