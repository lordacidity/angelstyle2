'use client';

import { useRef } from 'react';
import { BANDS } from '@/lib/ballpark/rules';

export interface Pin { id: string; value: number; mine: boolean }

/** Pins that would overlap go on separate lines under the strip. */
function lanes(pins: Pin[]): { pin: Pin; lane: number }[] {
  const last: number[] = [];
  return [...pins].sort((a, b) => a.value - b.value).map((pin) => {
    let lane = last.findIndex((v) => pin.value - v >= 12);
    if (lane < 0) lane = last.length;
    last[lane] = pin.value;
    return { pin, lane };
  });
}

/** The strip between the two ends, 0 on the left to 100 on the right. Give it
 *  onChange and it can be dragged; give it a target and it shows the zones. */
export default function Scale({ ends, value = null, onChange, target = null, pins = [] }: {
  ends: [string, string];
  value?: number | null;
  onChange?: (v: number) => void;
  target?: number | null;
  pins?: Pin[];
}) {
  const strip = useRef<HTMLDivElement>(null);
  const at = (x: number) => {
    const r = strip.current!.getBoundingClientRect();
    onChange?.(Math.round(Math.min(1, Math.max(0, (x - r.left) / r.width)) * 100));
  };
  const placed = lanes(pins);
  const rows = placed.reduce((m, p) => Math.max(m, p.lane + 1), 0);

  const zones = target === null ? [] : BANDS.flatMap((b, i) => {
    const inner = i ? BANDS[i - 1].within : 0;
    if (!i) return [{ key: 'mid', from: target - b.within, to: target + b.within, points: b.points, i }];
    return [
      { key: `l${i}`, from: target - b.within, to: target - inner, points: b.points, i },
      { key: `r${i}`, from: target + inner, to: target + b.within, points: b.points, i },
    ];
  });

  return (
    <div className="bp-scale">
      <div className="bp-ends"><span>{ends[0]}</span><span>{ends[1]}</span></div>
      <div
        ref={strip}
        className={`bp-strip${onChange ? ' live' : ''}${target !== null ? ' scored' : ''}`}
        {...(onChange ? {
          role: 'slider', tabIndex: 0, 'aria-label': `From ${ends[0]} to ${ends[1]}`,
          'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value ?? 50,
          onPointerDown: (e: React.PointerEvent) => { e.currentTarget.setPointerCapture(e.pointerId); at(e.clientX); },
          onPointerMove: (e: React.PointerEvent) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) at(e.clientX); },
          onKeyDown: (e: React.KeyboardEvent) => {
            const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
            if (d) { e.preventDefault(); onChange(Math.min(100, Math.max(0, (value ?? 50) + d))); }
          },
        } : {})}
      >
        <div className="bp-zones">
          {zones.map((z) => (
            <div key={z.key} className={`bp-zone z${z.i}`} style={{ left: `${z.from}%`, width: `${z.to - z.from}%` }}>{z.points}</div>
          ))}
        </div>
        {(onChange || value !== null) && (
          <div className={`bp-needle${value === null ? ' idle' : ''}`} style={{ left: `${value ?? 50}%` }}><i /></div>
        )}
      </div>
      {target !== null && !rows && <Key />}
      {rows > 0 && (
        <div className="bp-pins" style={{ height: rows * 32 + 6 }}>
          {placed.map(({ pin, lane }) => (
            <div key={pin.id} className="bp-pin" style={{ left: `${pin.value}%`, top: 0, height: lane * 32 + 32 }}>
              <b className={pin.mine ? 'mine' : ''}>{pin.mine ? 'You' : ''}</b>
            </div>
          ))}
        </div>
      )}
      {rows > 0 && <Key />}
    </div>
  );
}

/** What each color is worth. */
function Key() {
  return (
    <div className="bp-key">
      {BANDS.map((b, i) => <span key={b.points}><i className={`z${i}`} />{b.points}</span>)}
      <span><i className="miss" />0</span>
      <span>points</span>
    </div>
  );
}
