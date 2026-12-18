'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Power, RotateCw, X } from 'lucide-react';
import { ApiError, api, browserStreamSocketUrl, fetchBrowserFrame } from '@/lib/api';
import type { BrowserInput, BrowserSessionState } from '@/lib/types';

/** The server renders at this size; clicks are scaled from the shown frame to it. */
const VIEWPORT = { width: 1280, height: 800 };
// Idle poll floor while the tab is visible, and the follow-up frames fetched
// after every input: Odoo repaints asynchronously (RPC, then render), so the
// frame taken the instant the click returns usually still shows the old page.
const FRAME_MS = 300;
const HIDDEN_FRAME_MS = 3000;
const AFTER_INPUT_MS = [0, 120, 350, 800];
/** Stream reconnect backoff, and how many failures before polling takes over. */
const STREAM_RETRY_MS = [500, 1000, 2000, 4000];
const STREAM_GIVE_UP = 4;

/**
 * A browser beside the agent workspace.
 *
 * On an Odoo Online project it is a live view of a server-side session
 * (ADR-087, Option B): the person signs in here themselves, and the agent,
 * where the project grants `browser_control`, works in that same session
 * while they watch. Closing the panel's session signs it out for good.
 *
 * On any other project it is a plain iframe for a person to look at a site;
 * the agent never touches it, and odoo.sh / on-premise keep their own
 * connection.
 */
export function BrowserPanel({
  projectId,
  odooOnline,
  initialUrl,
  onClose,
}: {
  projectId: string;
  odooOnline: boolean;
  initialUrl: string | null;
  onClose: () => void;
}) {
  return (
    <aside
      aria-label="Browser"
      className="flex h-[70vh] min-w-0 flex-col overflow-hidden rounded-card border border-surface-border lg:sticky lg:top-6 lg:h-[calc(100dvh-6.5rem)]"
    >
      {odooOnline ? (
        <SessionBrowser projectId={projectId} onClose={onClose} />
      ) : (
        <FrameBrowser initialUrl={initialUrl} onClose={onClose} />
      )}
    </aside>
  );
}

function SessionBrowser({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [state, setState] = useState<BrowserSessionState | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  // The object URL behind `frame`, revoked once its replacement is set. A ref
  // rather than a second state field: `fetchFrame` reads and replaces it
  // outside React's render cycle, from both the poll timer and a click/key
  // handler, and must never revoke the URL still on screen.
  const currentFrameUrl = useRef<string | null>(null);
  // Guards the two frame sources (the 1s poll and an input's own refetch) from
  // overlapping: an input's refetch always wins, so a click never flashes a
  // stale polled frame it already made obsolete.
  const fetchInFlight = useRef(false);

  const load = useCallback(async () => {
    try {
      const next = await api.projects.browser(projectId);
      setState(next);
      if (next.url) setDraft(next.url);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The browser state could not be read.');
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Set when an input asks for a frame while one is already in flight, so a
  // fresh frame follows as soon as that one lands instead of being skipped.
  const refetchQueued = useRef(false);
  const fetchFrame = useCallback(async (): Promise<boolean> => {
    if (fetchInFlight.current) {
      refetchQueued.current = true;
      return true;
    }
    fetchInFlight.current = true;
    try {
      const next = await fetchBrowserFrame(projectId).catch(() => null);
      if (!next) return false;
      const previous = currentFrameUrl.current;
      currentFrameUrl.current = next;
      setFrame(next);
      if (previous) URL.revokeObjectURL(previous);
      return true;
    } finally {
      fetchInFlight.current = false;
      if (refetchQueued.current) {
        refetchQueued.current = false;
        void fetchFrame();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // The live stream (CDP screencast over /ws/browser): frames are pushed as
  // Chromium repaints and inputs go back over the same socket. While it is
  // up, polling is off; if it cannot be held, polling takes over as before.
  const socketRef = useRef<WebSocket | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamFailed, setStreamFailed] = useState(false);
  // Frames decoded off the main thread and drawn only once per animation
  // frame: a burst of frames never queues paints, the newest one wins.
  const pendingFrame = useRef<Blob | null>(null);
  const paintScheduled = useRef(false);

  const showBlob = useCallback((blob: Blob) => {
    pendingFrame.current = blob;
    if (paintScheduled.current) return;
    paintScheduled.current = true;
    requestAnimationFrame(() => {
      paintScheduled.current = false;
      const next = pendingFrame.current;
      pendingFrame.current = null;
      if (!next) return;
      const url = URL.createObjectURL(next);
      const previous = currentFrameUrl.current;
      currentFrameUrl.current = url;
      setFrame(url);
      if (previous) URL.revokeObjectURL(previous);
    });
  }, []);

  // A new session gets a fresh attempt at the stream.
  useEffect(() => {
    if (!state?.open) setStreamFailed(false);
  }, [state?.open]);

  useEffect(() => {
    if (!state?.open || streamFailed) return;
    let alive = true;
    let failures = 0;
    let retry: number | undefined;
    const connect = () => {
      const url = browserStreamSocketUrl(projectId);
      if (!url) {
        setStreamFailed(true);
        return;
      }
      const socket = new WebSocket(url);
      socket.binaryType = 'blob';
      socketRef.current = socket;
      socket.onopen = () => {
        failures = 0;
        setStreaming(true);
      };
      socket.onmessage = (event) => {
        if (event.data instanceof Blob) {
          showBlob(event.data);
          return;
        }
        try {
          const message = JSON.parse(String(event.data)) as { type: string; url?: string; message?: string };
          if (message.type === 'url' && message.url) setDraft(message.url);
          else if (message.type === 'ack') setError(null);
          else if (message.type === 'error' && message.message) setError(message.message);
        } catch {
          /* ignore */
        }
      };
      socket.onclose = (event) => {
        if (socketRef.current === socket) socketRef.current = null;
        setStreaming(false);
        if (!alive) return;
        // The session itself is gone: re-read state instead of reconnecting.
        if (event.code === 4410 || event.code === 4404) {
          void load();
          return;
        }
        failures += 1;
        if (failures >= STREAM_GIVE_UP) {
          setStreamFailed(true);
          return;
        }
        retry = window.setTimeout(connect, STREAM_RETRY_MS[Math.min(failures - 1, STREAM_RETRY_MS.length - 1)]);
      };
    };
    connect();
    return () => {
      alive = false;
      window.clearTimeout(retry);
      const socket = socketRef.current;
      socketRef.current = null;
      socket?.close();
      setStreaming(false);
    };
  }, [projectId, state?.open, streamFailed, load, showBlob]);

  // Poll frames while a session is open, as a floor - every input below also
  // fetches its own frame the instant the server confirms it, so a click feels
  // immediate instead of waiting out the rest of this interval. ponytail: 1 fps
  // JPEG polling, upgrade to a CDP screencast over the WebSocket if people
  // still find it choppy.
  useEffect(() => {
    if (!state?.open || streaming) return;
    let alive = true;
    const tick = async () => {
      const ok = await fetchFrame();
      if (alive && !ok) void load();
    };
    // A self-scheduling loop rather than setInterval: the next frame is asked
    // for only after the previous one landed, so a slow frame never stacks
    // requests, and a hidden tab drops to a slow poll.
    let timer: number | undefined;
    const loop = async () => {
      await tick();
      if (!alive) return;
      timer = window.setTimeout(() => void loop(), document.hidden ? HIDDEN_FRAME_MS : FRAME_MS);
    };
    void loop();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [projectId, state?.open, streaming, load, fetchFrame]);

  // The frame on screen is released only when the session view goes away, not
  // when the frame source switches between stream and poll.
  useEffect(
    () => () => {
      if (currentFrameUrl.current) {
        URL.revokeObjectURL(currentFrameUrl.current);
        currentFrameUrl.current = null;
      }
    },
    [],
  );

  // Inputs are sent one after another: fired concurrently, fast typing could
  // reach the page out of order ("hlelo").
  const inputQueue = useRef<Promise<void>>(Promise.resolve());
  const burstTimers = useRef<number[]>([]);
  useEffect(() => () => burstTimers.current.forEach((id) => window.clearTimeout(id)), []);

  const send = (input: BrowserInput) => {
    // On the stream, the input rides the socket (ordered server-side) and the
    // resulting repaint arrives by itself - no frame fetches needed.
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', input }));
      return Promise.resolve();
    }
    const run = async () => {
      try {
        const result = await api.projects.browserInput(projectId, input);
        if (input.type !== 'type' && input.type !== 'key') setDraft(result.url);
        setError(null);
        // The page changed server-side but may still be repainting; take a
        // short burst of frames so the result shows as soon as it renders.
        burstTimers.current.forEach((id) => window.clearTimeout(id));
        burstTimers.current = AFTER_INPUT_MS.map((ms) => window.setTimeout(() => void fetchFrame(), ms));
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'The browser did not accept that.');
        if (caught instanceof ApiError && caught.status === 404) void load();
      }
    };
    inputQueue.current = inputQueue.current.then(run);
    return inputQueue.current;
  };

  // A native listener, not JSX's onWheel: React registers wheel as a passive
  // document listener for scroll performance, so a JSX handler's
  // preventDefault() is silently ignored there. Without this, scrolling the
  // frame also scrolled the page behind it - the chat column moved along with
  // every scroll of the Odoo session.
  useEffect(() => {
    const node = imageRef.current;
    if (!node) return;
    // A trackpad fires dozens of wheel events a second; now that inputs are
    // queued in order, sending each one would build a backlog the page works
    // through long after the gesture ends. Sum them and send one scroll per
    // short window instead.
    let pending = 0;
    let flush: number | undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      pending += event.deltaY;
      if (flush !== undefined) return;
      flush = window.setTimeout(() => {
        flush = undefined;
        const dy = Math.round(pending);
        pending = 0;
        if (dy) void send({ type: 'scroll', dy });
      }, 60);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      node.removeEventListener('wheel', onWheel);
      window.clearTimeout(flush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      setState(await api.projects.openBrowser(projectId));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The browser could not start.');
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    await api.projects.closeBrowser(projectId).catch(() => undefined);
    setFrame(null);
    await load();
  };

  const click = (event: MouseEvent<HTMLImageElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    event.currentTarget.focus();
    void send({
      type: 'click',
      x: Math.round(((event.clientX - box.left) / box.width) * VIEWPORT.width),
      y: Math.round(((event.clientY - box.top) / box.height) * VIEWPORT.height),
    });
  };

  // Keys typed while the frame has focus go to the page, a character at a time.
  // ponytail: no IME composition; type into the URL box and paste if needed.
  const key = (event: KeyboardEvent<HTMLImageElement>) => {
    if (event.metaKey) return;
    event.preventDefault();
    if (event.key.length === 1 && !event.ctrlKey && !event.altKey) {
      void send({ type: 'type', text: event.key });
    } else {
      const combo = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && event.key.length > 1 && 'Shift', event.key]
        .filter(Boolean)
        .join('+');
      void send({ type: 'key', key: combo });
    }
  };

  const navigate = (event: FormEvent) => {
    event.preventDefault();
    if (draft.trim()) void send({ type: 'navigate', url: draft.trim() });
  };

  const open = state?.open === true;

  return (
    <>
      <Toolbar
        onBack={() => void send({ type: 'back' })}
        onForward={() => void send({ type: 'forward' })}
        onReload={() => void send({ type: 'reload' })}
        disabled={!open}
        draft={draft}
        setDraft={setDraft}
        onSubmit={navigate}
        onClose={onClose}
      >
        {open ? (
          <button type="button" className="icon-btn h-8 w-8" onClick={() => void stop()} aria-label="Sign out and close session" title="Sign out and close session">
            <Power className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
      </Toolbar>

      {open ? (
        <div className="min-h-0 flex-1 overflow-auto bg-surface-overlay">
          {frame ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              ref={imageRef}
              src={frame}
              alt="Live view of the Odoo session. Click to interact; focus it and type to send keys."
              tabIndex={0}
              onClick={click}
              onKeyDown={key}
              className="block w-full cursor-pointer select-none outline-none focus-visible:ring-2 focus-visible:ring-accent"
              draggable={false}
            />
          ) : (
            <p className="p-6 text-center text-meta text-content-subtle">Connecting…</p>
          )}
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-content-subtle">
          <Globe className="h-8 w-8" strokeWidth={1.5} aria-hidden="true" />
          <p className="text-callout text-content">Sign in to this project&apos;s Odoo</p>
          <p className="max-w-sm text-meta">
            Opens your Odoo Online instance here. You sign in yourself; Cartenz keeps no password, and the
            session ends when you close it or after 30 idle minutes.
          </p>
          {state && !state.enabled ? (
            <p className="max-w-sm text-meta">The in-portal browser is off on this server.</p>
          ) : (
            <button type="button" className="btn-primary btn-sm" onClick={() => void start()} disabled={busy || !state}>
              {busy ? 'Starting…' : 'Open Odoo'}
            </button>
          )}
        </div>
      )}

      <p className="border-t border-surface-border px-3 py-1.5 text-caption text-content-subtle" role="status">
        {error ??
          (open
            ? state?.agentAllowed
              ? 'The agent can work in this session once you approve it in the chat. Users, access and settings screens stay off-limits to it.'
              : 'Only you can use this session. Grant "Browser control" in project settings to let the agent work in it.'
            : 'Odoo Online only. Odoo.sh and on-premise projects keep their existing connection.')}
      </p>
    </>
  );
}

function FrameBrowser({ initialUrl, onClose }: { initialUrl: string | null; onClose: () => void }) {
  const [history, setHistory] = useState<string[]>(initialUrl ? [initialUrl] : []);
  const [index, setIndex] = useState(initialUrl ? 0 : -1);
  const [draft, setDraft] = useState(initialUrl ?? '');
  const [reloadKey, setReloadKey] = useState(0);
  const url = index >= 0 ? history[index] : null;

  const go = (to: number) => {
    setIndex(to);
    setDraft(history[to]);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next = normalizeUrl(draft);
    if (!next) return;
    setHistory([...history.slice(0, index + 1), next]);
    setIndex(index + 1);
    setDraft(next);
  };

  return (
    <>
      <Toolbar
        onBack={() => go(index - 1)}
        onForward={() => go(index + 1)}
        onReload={() => setReloadKey((k) => k + 1)}
        disabled={!url}
        draft={draft}
        setDraft={setDraft}
        onSubmit={submit}
        onClose={onClose}
      >
        {url ? (
          <a href={url} target="_blank" rel="noreferrer" className="icon-btn h-8 w-8" aria-label="Open in new tab" title="Open in new tab">
            <ExternalLink className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </a>
        ) : null}
      </Toolbar>
      {url ? (
        <iframe
          key={`${url}#${reloadKey}`}
          src={url}
          title="Browser"
          className="min-h-0 flex-1 bg-white"
          // No allow-top-navigation, so a framed page cannot navigate Cartenz itself.
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals"
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-content-subtle">
          <Globe className="h-8 w-8" strokeWidth={1.5} aria-hidden="true" />
          <p className="text-callout text-content">Browse the web</p>
          <p className="text-meta">Type a URL to open a site.</p>
        </div>
      )}
      {url ? (
        <p className="border-t border-surface-border px-3 py-1.5 text-caption text-content-subtle">
          Blank page? The site refuses to be shown inside another app. Use{' '}
          <a href={url} target="_blank" rel="noreferrer" className="link">
            open in new tab
          </a>
          .
        </p>
      ) : null}
    </>
  );
}

function Toolbar({
  onBack,
  onForward,
  onReload,
  disabled,
  draft,
  setDraft,
  onSubmit,
  onClose,
  children,
}: {
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  disabled: boolean;
  draft: string;
  setDraft: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1 border-b border-surface-border p-2">
      <button type="button" className="icon-btn h-8 w-8 shrink-0" onClick={onBack} disabled={disabled} aria-label="Back">
        <ArrowLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button type="button" className="icon-btn h-8 w-8 shrink-0" onClick={onForward} disabled={disabled} aria-label="Forward">
        <ArrowRight className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button type="button" className="icon-btn h-8 w-8 shrink-0" onClick={onReload} disabled={disabled} aria-label="Reload">
        <RotateCw className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
      <form onSubmit={onSubmit} className="min-w-0 flex-1">
        <label htmlFor="browser-url" className="sr-only">
          URL
        </label>
        <input
          id="browser-url"
          type="text"
          inputMode="url"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Type a URL"
          className="field-input h-8 w-full text-meta"
        />
      </form>
      {/* shrink-0 so these never lose space to the URL field, which only
          shrinks: without it, a narrow panel pushed "Hide browser" partly
          under the field instead of beside it. */}
      <div className="flex shrink-0 items-center gap-1">
        {children}
        <button type="button" className="icon-btn h-8 w-8" onClick={onClose} aria-label="Hide browser">
          <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** Adds https:// to a bare host; only http(s) is allowed, so `javascript:` cannot run. */
export function normalizeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}
