import {
  PRINTER_PROFILES,
  PRINTER_PROFILE_IDS,
  type PrinterProfile,
} from '../../src/domain/printers.js';
import type { PrinterChoice } from './api.js';

// A reslice opens a new document. Keep the choice local to this tab and result.
export function rememberPrinter(fileId: string, printerId: string) {
  try {
    sessionStorage.setItem('pi_wedge:printer:' + fileId, printerId);
  } catch {
    // Without storage, multiple destinations require an explicit selection again.
  }
}

export function selectedPrinter(fileId: string, targets: PrinterChoice[]) {
  const single = targets.length === 1 ? targets[0]!.id : '';
  try {
    return sessionStorage.getItem('pi_wedge:printer:' + fileId) ?? single;
  } catch {
    return single;
  }
}

type Option = { profile: PrinterProfile; name: string; id?: string };

function modelName(profile: PrinterProfile) {
  return PRINTER_PROFILES[profile].name.replace('Bambu Lab ', '');
}

export type PrinterPickerProps = {
  profile: PrinterProfile;
  choices: PrinterChoice[];
  disabled: boolean;
  reslicing: boolean;
  error: string;
  onReslice: (profile: PrinterProfile, printerId?: string) => void;
};

export function PrinterPicker({
  profile,
  choices,
  disabled,
  reslicing,
  error,
  onReslice,
  destination,
  onSelect,
}: PrinterPickerProps & {
  destination?: string;
  onSelect?: (printerId: string) => void;
}) {
  const options = PRINTER_PROFILE_IDS.flatMap<Option>((profile) => {
    const machines = choices.filter((choice) => choice.profile === profile);
    const label = modelName(profile);
    if (!machines.length) return [{ profile, name: label }];
    return machines.map(({ id, name }) => ({
      id,
      profile,
      name: name.includes(label) ? name : label + ' · ' + name,
    }));
  });
  const selected = options.find(
    (option) => option.profile === profile && option.id === destination,
  );
  return (
    <div className="machine-card">
      <label htmlFor="printer-profile">プリンター</label>
      <select
        id="printer-profile"
        value={selected?.id ?? selected?.profile ?? ''}
        disabled={disabled || reslicing}
        onChange={(event) => {
          const option = options.find(({ id, profile }) => (id ?? profile) === event.target.value);
          if (!option) return;
          if (option.profile !== profile) onReslice(option.profile, option.id);
          else if (option.id) onSelect?.(option.id);
        }}
      >
        {!selected && (
          <option value="" disabled>
            {modelName(profile)} · 印刷先を選択
          </option>
        )}
        {options.map(({ id, name, profile }) => (
          <option key={id ?? profile} value={id ?? profile}>
            {name} · {PRINTER_PROFILES[profile].size} mm
          </option>
        ))}
      </select>
      {reslicing && <p role="status">スライス中…</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <small>0.4 mm ノズル · Generic PLA</small>
    </div>
  );
}
