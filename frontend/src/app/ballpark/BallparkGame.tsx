'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { MAX_CLUE, MAX_NAME, MAX_PLAYERS } from '@/lib/ballpark/rules';
import type { View, ViewPlayer } from '@/lib/ballpark/types';
import Scale from './Scale';

// ── This phone's seat ────────────────────────────────────────────────────────

const SEAT_KEY = 'ballpark.seat.v1';
const NAME_KEY = 'ballpark.name.v1';
const FOLLOW_KEY = 'ballpark.follow.v1';
const POLL_MS = 1000;

interface Seat { code: string; token: string }

function load<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function save(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* private mode */ }
}

const tidyCode = (v: string) => v.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
const linkCode = () => tidyCode(new URLSearchParams(location.search).get('c') ?? '');
const setLink = (code: string | null) => history.replaceState(null, '', code ? `/ballpark?c=${code}` : '/ballpark');

class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function call<T>(code: string, token?: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/sloan/ask?ballpark=${code}`, {
      method: body ? 'POST' : 'GET',
      cache: 'no-store',
      headers: { ...(token ? { 'x-player': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ApiError('No connection. Try again.', 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error ?? 'Something went wrong. Try again.', res.status);
  return data as T;
}

type Enter = (name: string, canFollow: boolean, code: string | null) => Promise<void>;
type Act = (action: Record<string, unknown>) => Promise<void>;

// ── Page ─────────────────────────────────────────────────────────────────────

export default function BallparkGame() {
  const [seat, setSeatState] = useState<Seat | null>(() => {
    const saved = load<Seat>(SEAT_KEY);
    const code = linkCode();
    return saved && (!code || code === saved.code) ? saved : null;
  });
  const [view, setView] = useState<View | null>(null);
  const [notice, setNotice] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);

  // An answer that left the server before a newer one is dropped.
  const take = useCallback((v: View) => setView((old) => (old && old.code === v.code && old.version > v.version ? old : v)), []);

  const sit = useCallback((next: Seat | null, v: View | null, why = '') => {
    save(SEAT_KEY, next);
    setLink(next?.code ?? null);
    setSeatState(next);
    setView(v);
    setNotice(why);
    setOffline(false);
  }, []);

  useEffect(() => {
    if (!seat) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped || running || document.visibilityState !== 'visible') return;
      running = true;
      clearTimeout(timer);
      let wait = POLL_MS;
      try {
        const { view: v } = await call<{ view: View }>(seat.code, seat.token);
        if (stopped) return;
        take(v);
        setOffline(false);
      } catch (err) {
        if (stopped) return;
        const status = (err as ApiError).status;
        if (status === 401 || status === 404) {
          sit(null, null, status === 401 ? 'You are no longer in that game.' : 'That game is over.');
          return;
        }
        setOffline(true);
        wait = 3000;
      } finally {
        running = false;
      }
      timer = setTimeout(tick, wait);
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', tick); };
  }, [seat, take, sit]);

  const enter: Enter = async (name, canFollow, code) => {
    setBusy(true);
    setNotice('');
    try {
      const r = await call<{ token: string; view: View }>(code ?? '', undefined, { type: 'join', name, canFollow });
      save(NAME_KEY, name);
      save(FOLLOW_KEY, canFollow);
      sit({ code: r.view.code, token: r.token }, r.view);
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const act: Act = async (action) => {
    if (!seat || !view || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const r = await call<{ view: View | null }>(seat.code, seat.token, { step: view.step, ...action });
      if (r.view) take(r.view);
      else sit(null, null);
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!seat) return <Home onEnter={enter} busy={busy} notice={notice} />;
  if (!view) return <main className="bp"><p className="bp-mid">{offline ? 'No connection. Trying again.' : 'Getting your game.'}</p></main>;

  const Phase = { lobby: Lobby, clue: Writing, guess: Guessing, reveal: Reveal, scores: Scores, final: Scores }[view.phase];
  return (
    <main className="bp">
      <header className="bp-top">
        <span className="bp-code">{view.code}</span>
        <span className="bp-where">{view.phase !== 'lobby' && view.phase !== 'final' && `Round ${view.round} of ${view.rounds}`}</span>
        <Sure className="bp-small" label="Leave" sure="Leave game?" onSure={() => act({ type: 'leave' })} />
      </header>
      {(offline || notice) && <p className="bp-notice" role="status">{offline ? 'Lost the connection. Trying again.' : notice}</p>}
      {/* Keyed by step so a new clue never starts with the last one's slider. */}
      <Phase key={view.step} view={view} act={act} busy={busy} />
    </main>
  );
}

// ── Pieces ───────────────────────────────────────────────────────────────────

const COLORS = ['#2563eb', '#c2410c', '#15803d', '#be185d', '#0f766e', '#a16207', '#b91c1c', '#4d7c0f', '#0369a1', '#9333ea', '#57534e', '#1e3a8a'];
const colorOf = (view: View, id: string) => COLORS[Math.max(0, view.players.findIndex((p) => p.id === id)) % COLORS.length];
const nameOf = (view: View, id: string) => (id === view.me ? 'You' : view.players.find((p) => p.id === id)?.name ?? 'Someone who left');
const total = (p: ViewPlayer) => p.guessPoints + p.cluePoints;
const letter = (name: string) => [...name][0]?.toUpperCase() ?? '?';

function Dot({ view, id }: { view: View; id: string }) {
  const p = view.players.find((x) => x.id === id);
  return <b className="bp-dot" style={{ background: colorOf(view, id) }}>{letter(p?.name ?? '?')}</b>;
}

/** A button that asks once before it does anything. */
function Sure({ label, sure, onSure, className }: { label: string; sure: string; onSure: () => void; className: string }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 2500);
    return () => clearTimeout(t);
  }, [asking]);
  return (
    <button className={`${className}${asking ? ' sure' : ''}`} onClick={() => { if (asking) onSure(); setAsking(!asking); }}>
      {asking ? sure : label}
    </button>
  );
}

/** Who is still writing, by name; how many are still guessing, by number only,
 *  since the one name missing from that list would be the clue's author. */
function Waiting({ view, act, canSkip }: { view: View; act: Act; canSkip: boolean }) {
  const c = view.clue;
  const left = view.players.filter((p) => (c ? p.away : !p.done));
  return (
    <div className="bp-foot">
      <p className="bp-dim">{c ? `${c.guessesIn} of ${c.guessers} guesses in` : 'Still writing:'}</p>
      <div className="bp-chips">
        {left.map((p) => <span key={p.id} className="bp-chip"><Dot view={view} id={p.id} />{nameOf(view, p.id)}{p.away && <em>away</em>}</span>)}
      </div>
      {view.host === view.me && canSkip && (
        <Sure className="bp-btn quiet" label="Go on without them" sure="Tap again to go on" onSure={() => act({ type: 'skip' })} />
      )}
    </div>
  );
}

function HostButton({ view, busy, onClick, children }: { view: View; busy: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <div className="bp-foot">
      {view.host === view.me
        ? <button className="bp-btn" disabled={busy} onClick={onClick}>{children}</button>
        : <p className="bp-dim">Waiting for {nameOf(view, view.host)} to continue.</p>}
    </div>
  );
}

// ── Screens ──────────────────────────────────────────────────────────────────

function Home({ onEnter, busy, notice }: { onEnter: Enter; busy: boolean; notice: string }) {
  const [name, setName] = useState(() => load<string>(NAME_KEY) ?? '');
  const [follow, setFollow] = useState(() => load<boolean>(FOLLOW_KEY) === true);
  const [invited, setInvited] = useState(linkCode);
  const [code, setCode] = useState('');
  const ready = !!name.trim() && !busy;
  const joining = invited || code;

  return (
    <main className="bp">
      <div className="bp-hero">
        <h1>Ballpark</h1>
        <p>Score by giving a good clue. Score by guessing everyone else&apos;s.</p>
      </div>
      <form
        className="bp-form"
        onSubmit={(e) => { e.preventDefault(); if (ready && joining.length === 4) onEnter(name.trim(), follow, joining); }}
      >
        <label>Your name
          <input value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} autoComplete="off" enterKeyHint="done" />
        </label>
        <label className="bp-toggle">
          <span>Are you Grammy or Mergirl?</span>
          <input type="checkbox" role="switch" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
        </label>
        {notice && <p className="bp-notice" role="alert">{notice}</p>}
        {invited ? (
          <>
            <button className="bp-btn" disabled={!ready}>Join game {invited}</button>
            <button type="button" className="bp-btn quiet" onClick={() => { setInvited(''); setLink(null); }}>Use a different code</button>
          </>
        ) : (
          <>
            <label>Game code
              <input
                className="bp-codebox" value={code} onChange={(e) => setCode(tidyCode(e.target.value))}
                autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} enterKeyHint="go"
              />
            </label>
            <button className="bp-btn" disabled={!ready || code.length !== 4}>Join game</button>
            <button type="button" className="bp-btn quiet" disabled={!ready} onClick={() => onEnter(name.trim(), follow, null)}>Host a new game</button>
          </>
        )}
      </form>
    </main>
  );
}

interface ScreenProps { view: View; act: Act; busy: boolean }

function Lobby({ view, act, busy }: ScreenProps) {
  const [copied, setCopied] = useState(false);
  const host = view.host === view.me;
  const link = `${location.origin}/ballpark?c=${view.code}`;

  const invite = async () => {
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ title: 'Ballpark', text: `Join my game, code ${view.code}`, url: link }); return; }
      catch (err) { if ((err as Error).name === 'AbortError') return; }
    }
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { window.prompt('Copy this link', link); }
  };

  return (
    <>
      <section className="bp-invite">
        <p className="bp-dim">Game code</p>
        <div className="bp-bigcode">{view.code}</div>
        <button className="bp-btn quiet" onClick={invite}>{copied ? 'Link copied' : 'Send invite link'}</button>
      </section>
      <section>
        <h2>Players <span>{view.players.length} of {MAX_PLAYERS}</span></h2>
        <ul className="bp-list">
          {view.players.map((p) => (
            <li key={p.id}>
              <Dot view={view} id={p.id} />
              <span className="bp-name">{p.name}{p.id === view.me && ' (you)'}</span>
              {p.id === view.host && <em>host</em>}
              {p.away && <em>away</em>}
              {host && p.id !== view.me && <Sure className="bp-small" label="Remove" sure="Remove?" onSure={() => act({ type: 'kick', player: p.id })} />}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Clues each</h2>
        <div className="bp-seg">
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} className={view.rounds === n ? 'on' : ''} aria-pressed={view.rounds === n} disabled={!host || busy || n > view.maxRounds} onClick={() => act({ type: 'rounds', rounds: n })}>{n}</button>
          ))}
        </div>
      </section>
      <div className="bp-foot">
        {host
          ? <button className="bp-btn" disabled={busy || view.players.length < 2} onClick={() => act({ type: 'start' })}>{view.players.length < 2 ? 'Waiting for players' : 'Start game'}</button>
          : <p className="bp-dim">Waiting for {nameOf(view, view.host)} to start.</p>}
      </div>
    </>
  );
}

function Writing({ view, act, busy }: ScreenProps) {
  const [text, setText] = useState('');
  const w = view.writing;
  if (!w) return <><p className="bp-mid">You&apos;re in. Guessing starts soon.</p><Waiting view={view} act={act} canSkip={false} /></>;

  const anyDone = view.players.some((p) => p.done);
  return (
    <>
      <div className="bp-say">
        <h1>{w.text === null ? 'Write a clue that lands here' : w.text}</h1>
        <p className="bp-dim">{w.text === null ? 'Only you can see the target. Name something that belongs right on the 10.' : 'Your clue is in.'}</p>
      </div>
      <Scale ends={w.ends} target={w.target} />
      {w.text === null ? (
        <form className="bp-form" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) act({ type: 'clue', text }); }}>
          <label>Your clue
            <input value={text} maxLength={MAX_CLUE} onChange={(e) => setText(e.target.value)} autoComplete="off" enterKeyHint="send" />
          </label>
          <p className="bp-dim">No numbers, and none of the words on the scale.</p>
          <button className="bp-btn" disabled={busy || !text.trim()}>Send clue</button>
          {w.rerollsLeft > 0 && (
            <button type="button" className="bp-btn quiet" disabled={busy} onClick={() => act({ type: 'reroll' })}>Swap the scale ({w.rerollsLeft} left)</button>
          )}
        </form>
      ) : <Waiting view={view} act={act} canSkip={anyDone} />}
    </>
  );
}

function ClueHead({ view }: { view: View }) {
  const c = view.clue!;
  return (
    <div className="bp-say">
      <p className="bp-dim">Clue {c.number} of {c.of}{c.mine && ', yours'}</p>
      <h1>{c.text}</h1>
    </div>
  );
}

function Guessing({ view, act, busy }: ScreenProps) {
  const [value, setValue] = useState<number | null>(null);
  const c = view.clue!;
  const mine = c.mine;
  const locked = c.myGuess !== null || c.followed;
  return (
    <>
      <ClueHead view={view} />
      <Scale ends={c.ends} target={c.target} value={mine ? null : c.myGuess ?? value} onChange={mine || locked ? undefined : setValue} />
      {c.followed && <p className="bp-center">You&apos;re going with the group&apos;s average.</p>}
      {mine || locked ? <Waiting view={view} act={act} canSkip /> : (
        <div className="bp-foot">
          <button className="bp-btn" disabled={busy || value === null} onClick={() => act({ type: 'guess', value })}>{value === null ? 'Drag to guess' : 'Lock it in'}</button>
          {c.canFollow && (
            <button className="bp-btn quiet" disabled={busy} onClick={() => act({ type: 'guess', value: 'group' })}>Not sure? Go with the group</button>
          )}
        </div>
      )}
    </>
  );
}

function Reveal({ view, act, busy }: ScreenProps) {
  const c = view.clue!;
  const guesses = c.guesses ?? [];
  const mine = guesses.find((g) => g.mine);
  const got = c.mine ? c.clueScore ?? 0 : mine?.points ?? 0;
  const last = c.number === c.of;
  return (
    <>
      <ClueHead view={view} />
      <Scale ends={c.ends} target={c.target} pins={guesses.map((g, i) => ({ id: String(i), value: g.value, mine: g.mine }))} />
      <div className="bp-result">
        <div className={got ? 'up' : ''}><b>+{got}</b><span>{c.mine ? 'for your clue' : mine ? (c.followed ? 'for going with the group' : 'for your guess') : 'no guess from you'}</span></div>
        {!c.mine && <div><b>+{c.clueScore}</b><span>for whoever wrote it</span></div>}
      </div>
      <HostButton view={view} busy={busy} onClick={() => act({ type: 'next' })}>
        {!last ? 'Next clue' : view.round < view.rounds ? 'See scores' : 'Final scores'}
      </HostButton>
    </>
  );
}

/** Standings: between rounds, and at the end. */
function Scores({ view, act, busy }: ScreenProps) {
  const final = view.phase === 'final';
  const rows = [...view.players].sort((a, b) => total(b) - total(a));
  const best = total(rows[0]);
  const winners = rows.filter((p) => total(p) === best).map((p) => nameOf(view, p.id));
  const headline = winners.length > 1 ? `${winners.slice(0, -1).join(', ')} and ${winners.at(-1)} tie`
    : winners[0] === 'You' ? 'You win' : `${winners[0]} wins`;
  return (
    <>
      <div className="bp-say"><h1>{final ? headline : `Scores after round ${view.round}`}</h1></div>
      <ul className="bp-list">
        <li className="bp-cols"><span className="bp-name" /><span>Guesses</span><span>Clues</span><span>Total</span></li>
        {rows.map((p) => (
          <li key={p.id} className={p.id === view.me ? 'me' : ''}>
            <span className="bp-rank">{rows.findIndex((r) => total(r) === total(p)) + 1}</span>
            <Dot view={view} id={p.id} />
            <span className="bp-name">{nameOf(view, p.id)}</span>
            <span className="bp-num">{p.guessPoints}</span><span className="bp-num">{p.cluePoints}</span>
            <span className="bp-num bp-total">{total(p)}</span>
          </li>
        ))}
      </ul>
      <HostButton view={view} busy={busy} onClick={() => act({ type: final ? 'again' : 'next' })}>{final ? 'Play again' : 'Next round'}</HostButton>
    </>
  );
}
