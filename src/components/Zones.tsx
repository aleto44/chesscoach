import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { useAnalysis, useCanAnalyze } from "../analysis/layer";
import { useEndgame } from "../endgames/session";
import { useOpening } from "../openings/session";
import { isPhone } from "../backend";
import { useDrawMode } from "./DrawMode";

/**
 * Zone view: the top bar's eye. Shades the squares each side's pieces control on every board
 * (src/chess/zones.ts), and around each king marks where it could go and what's taken away, for
 * seeing mating nets. Clicking a piece shows that piece's zone alone. A display choice, so it's
 * kept per device. It goes where the analysis board may (`analysisSource`: never in a rated game,
 * not while a puzzle, drill, guess or plan is still to be answered), and also all through the
 * endgame and opening trainers, where seeing the net is the lesson (mating with K+Q, the box).
 */
export type ZoneShow = "both" | "w" | "b";

interface ZoneState {
  on: boolean;
  show: ZoneShow;
  /** The kings' escape squares: free, taken away, or blocked by their own pieces. */
  king: boolean;
  /** Whether the screen under it allows zones now (set by the button, which follows the screens). */
  allowed: boolean;
}

const KEY = "zoneView";

function load(): Omit<ZoneState, "allowed"> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { on: !!v.on, show: v.show === "w" || v.show === "b" ? v.show : "both", king: v.king !== false };
  } catch {
    return { on: false, show: "both", king: true };
  }
}

export const useZones = create<ZoneState>(() => ({ ...load(), allowed: false }));
useZones.subscribe((s) => localStorage.setItem(KEY, JSON.stringify({ on: s.on, show: s.show, king: s.king })));

/** Whether boards should draw zones right now. */
export const useZonesActive = () => useZones((z) => z.on && z.allowed);

export function ZoneButton() {
  const analyzing = useAnalysis((a) => a !== null);
  const canAnalyze = useCanAnalyze();
  const endgame = useEndgame((e) => e !== null);
  const opening = useOpening((o) => o !== null);
  const allowed = analyzing || canAnalyze || endgame || opening;
  const { on, show, king } = useZones();
  /**
   * Where the open menu sits (fixed, under the button). It's on the page, not inside the top bar:
   * on phones the bar scrolls sideways, which would cut off anything that drops out of it.
   */
  const [menu, setMenu] = useState<{ top: number; right: number } | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const toggle = () => {
    if (menu) return setMenu(null);
    const r = wrap.current!.getBoundingClientRect();
    setMenu({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
  };

  useEffect(() => useZones.setState({ allowed }), [allowed]);
  useEffect(() => {
    if (!allowed) setMenu(null);
  }, [allowed]);
  // The menu closes on any press outside it.
  useEffect(() => {
    if (!menu) return;
    const off = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!wrap.current?.contains(t) && !pop.current?.contains(t)) setMenu(null);
    };
    document.addEventListener("pointerdown", off, true);
    return () => document.removeEventListener("pointerdown", off, true);
  }, [menu]);

  if (!allowed) return null;
  const set = (p: Partial<ZoneState>) => useZones.setState(p);
  const pick = (s: ZoneShow) => set({ on: true, show: s });
  return (
    <span className="zone-wrap" ref={wrap}>
      <button
        className={`icon zone-button ${on ? "on" : ""}`}
        onClick={toggle}
        title="Zone view: the squares each side's pieces control"
        aria-label="Zone view"
        aria-pressed={on}
        aria-expanded={!!menu}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
          <rect x="3" y="3" width="18" height="18" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="7.5" y="7.5" width="9" height="9" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" opacity={on ? 0.55 : 1} />
          <circle cx="12" cy="12" r="1.8" fill="currentColor" />
        </svg>
      </button>
      {/* On the page, not in the top bar: see `menu`. */}
      {menu &&
        createPortal(
          <div className="zone-menu" role="menu" ref={pop} style={{ top: menu.top, right: menu.right }}>
            <div className="zone-menu-title">Zone view</div>
            {(
              [
                [null, "Off"],
                ["both", "Both sides"],
                ["w", "White's zone"],
                ["b", "Black's zone"],
              ] as const
            ).map(([s, label]) => {
              const checked = s === null ? !on : on && show === s;
              return (
                <button
                  key={label}
                  role="menuitemradio"
                  aria-checked={checked}
                  className={checked ? "checked" : ""}
                  onClick={() => (s === null ? set({ on: false }) : pick(s))}
                >
                  {s && <span className={`zone-swatch ${s}`} aria-hidden />}
                  {label}
                </button>
              );
            })}
            <label className="zone-king">
              <input type="checkbox" checked={king} onChange={(e) => set({ king: e.target.checked })} />
              King's escape squares
            </label>
            <div className="zone-help">Click a piece to see its zone alone; drag one to see the zones change.</div>
          </div>,
          document.body,
        )}
      {isPhone && on && !menu && createPortal(<ZoneOff />, document.body)}
    </span>
  );
}

/**
 * Phones: while zones show, a big button low on the right, under the thumb, turns them off, like
 * draw mode's stop button. Above draw mode's buttons when both are on.
 */
function ZoneOff() {
  const drawing = useDrawMode((d) => d.on);
  return (
    <div className={`zone-float ${drawing ? "raised" : ""}`}>
      <button onClick={() => useZones.setState({ on: false })} title="Turn zone view off" aria-label="Turn zone view off">
        <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden>
          <rect x="3" y="3" width="18" height="18" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="7.5" y="7.5" width="9" height="9" fill="currentColor" opacity="0.55" />
          <path d="M4 20L20 4" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
