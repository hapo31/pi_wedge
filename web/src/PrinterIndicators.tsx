import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import { printerIndicatorsOptions } from './query-options.js';

const labels = { offline: 'オフライン', ready: '準備OK', busy: 'ビジー' };

export function PrinterIndicators() {
  const detailsId = useId();
  const { data, isError } = useQuery(printerIndicatorsOptions);
  if (!data?.length) return null;
  const printers = data.map(({ name, state }) => {
    const activity = isError ? 'offline' : state;
    return { name, activity, label: labels[activity] };
  });
  return (
    <>
      <button
        type="button"
        className="printer-indicators"
        popoverTarget={detailsId}
        aria-label={`プリンターの状態 ${printers.map((p) => p.name + ' ' + p.label).join('、')}`}
      >
        {printers.map(({ name, activity, label }, index) => (
          <span className="printer-indicator" key={index} title={`${name} ${label}`}>
            <span className="printer-dot" data-state={activity} />
            <span className="printer-name">{name}</span>
          </span>
        ))}
      </button>
      <ul id={detailsId} popover="auto" className="printer-details" aria-label="プリンターの状態">
        {printers.map(({ name, activity, label }, index) => (
          <li key={index}>
            <span className="printer-dot" data-state={activity} />
            <span>{name}</span>
            <span>{label}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
