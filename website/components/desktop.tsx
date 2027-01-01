'use client';

import { type KeyboardEvent, type ReactNode, useRef, useState } from 'react';
import { CopyButton } from './copy-button';
import { Fox } from './fox';

const INSTALL = `git clone https://github.com/brighteyekid/foxhole-ctx.git ~/foxhole-ctx
cd ~/foxhole-ctx
npm ci && npm run build
mkdir -p ~/.local/bin
ln -sf ~/foxhole-ctx/cli/dist/cli.js ~/.local/bin/ctx
ctx daemon start`;

const icon = (path: ReactNode) => (
  <svg
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.200"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {path}
  </svg>
);

const APPS = [
  {
    id: 'browser',
    name: 'Browser',
    icon: icon(
      <>
        <circle cx="16" cy="16" r="10" />
        <path d="M6 16h20M16 6c6 6 6 14 0 20M16 6c-6 6-6 14 0 20" />
      </>,
    ),
  },
  { id: 'agent', name: 'Coding agent', icon: icon(<path d="m11 10-6 6 6 6m10-12 6 6-6 6M18 8l-4 16" />) },
  { id: 'dashboard', name: 'Dashboard', icon: <Fox /> },
  { id: 'terminal', name: 'Terminal', icon: icon(<path d="m7 10 6 6-6 6m10 0h8" />) },
] as const;

type AppId = (typeof APPS)[number]['id'];

const DECISION = 'scope every query by tenant id';

/** A small working model of the product. All four windows read the same state, as the real tools share one database. */
export function Desktop() {
  const [active, setActive] = useState<AppId>('browser');
  const [saved, setSaved] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  const dock = useRef<HTMLDivElement>(null);

  function onDockKey(event: KeyboardEvent) {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = APPS.findIndex((app) => app.id === active);
    const next = (index + step + APPS.length) % APPS.length;
    setActive(APPS[next].id);
    dock.current?.querySelectorAll('button')[next]?.focus();
  }

  const windows: Record<AppId, ReactNode> = {
    browser: (
      <div className="chat">
        <div className="chat-log">
          <p className="ask">How should we keep customers&rsquo; data apart?</p>
          <div className="answer">
            <p>Filter in the query layer first, then enforce it again in the database.</p>
            <p>
              <mark data-on={saved}>Decision: {DECISION}</mark>
            </p>
          </div>
        </div>
        <div className="popup">
          <p className="popup-head">
            <Fox /> foxhole-ctx
          </p>
          <strong>Designing tenant isolation</strong>
          <p>2 messages on Claude</p>
          <button type="button" className="button" disabled={saved} onClick={() => setSaved(true)}>
            {saved ? 'Saved' : 'Save conversation'}
          </button>
          <p role="status">{saved && 'Saved 2 messages and found 1 memory.'}</p>
        </div>
      </div>
    ),
    agent: (
      <div className="term">
        <p className="dim">New session in ~/code/atlas</p>
        <p>
          <b>ctx_brief</b> atlas
        </p>
        <p className="head">## Pinned Constraints</p>
        <p>- [constraint | pinned] Every API route checks the tenant before it reads a row.</p>
        <p className="head">## Recent Decisions</p>
        {saved ? (
          <p className="fresh">- [decision | auto] {DECISION}</p>
        ) : (
          <p className="dim">
            Empty.{' '}
            <button type="button" className="inline" onClick={() => setActive('browser')}>
              Save the conversation in the browser
            </button>{' '}
            and it appears here.
          </p>
        )}
        {kept && (
          <>
            <p className="head">## Relevant Context</p>
            <p className="fresh">- [fact] {kept}</p>
          </>
        )}
      </div>
    ),
    dashboard: (
      <div className="dash">
        <h3>{kept ? 'No conflicts right now' : 'Two memories disagree'}</h3>
        <p>
          {kept
            ? 'Every agent now gets the memory you kept. The other stays in the history.'
            : 'Agents see both marked as disputed until you keep one.'}
        </p>
        {(kept ? [kept] : ['Sessions expire after 24 hours.', 'Sessions expire after 12 hours.']).map((text) => (
          <div className="claim" key={text}>
            <p>{text}</p>
            {kept ? (
              <button type="button" className="button quiet" onClick={() => setKept(null)}>
                Undo
              </button>
            ) : (
              <button type="button" className="button" onClick={() => setKept(text)}>
                Keep this one
              </button>
            )}
          </div>
        ))}
      </div>
    ),
    terminal: (
      <div className="term install">
        <CopyButton text={INSTALL} />
        <pre tabIndex={0}>{INSTALL}</pre>
        <p className="dim">Needs Linux or macOS, and Node.js 22.</p>
      </div>
    ),
  };

  return (
    <div className="scene">
      <div className="window" role="tabpanel" id="app-window" aria-labelledby={`dock-${active}`} data-app={active}>
        <p className="title-bar">{APPS.find((app) => app.id === active)?.name}</p>
        <div className="window-body" key={active}>
          {windows[active]}
        </div>
      </div>

      <div className="horizon">
        <div className="fox-peek" data-up={saved}>
          <Fox />
        </div>
        <svg className="hill" viewBox="0 0 1440 120" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 64C240 20 430 18 720 40s480 34 720-4v84H0z" />
        </svg>
        <div className="dock" role="tablist" aria-label="Apps in this demo" ref={dock} onKeyDown={onDockKey}>
          {APPS.map((app) => (
            <button
              key={app.id}
              id={`dock-${app.id}`}
              type="button"
              role="tab"
              aria-selected={app.id === active}
              aria-controls="app-window"
              tabIndex={app.id === active ? 0 : -1}
              onClick={() => setActive(app.id)}
            >
              <span className="dock-icon">{app.icon}</span>
              {app.name}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
