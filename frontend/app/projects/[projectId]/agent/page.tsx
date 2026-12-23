'use client';

import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  FileText,
  Image as ImageIcon,
  MessagesSquare,
  PanelLeft,
  PanelRight,
  Package,
  Paperclip,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { useRequireAuth } from '@/lib/auth';
import { ApiError, api } from '@/lib/api';
import { useTaskStream } from '@/lib/use-task-stream';
import { findGapRequirement, gapTaskPrompt } from '@/lib/gap-task';
import { AppShell } from '@/components/ui/app-shell';
import { PageLoading, Spinner } from '@/components/ui/spinner';
import { StatusBadge } from '@/components/ui/status-badge';
import { StatusDot } from '@/components/ui/status-dot';
import { Alert } from '@/components/ui/alert';
import { BackLink } from '@/components/ui/page';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton, SkeletonText } from '@/components/ui/skeleton';
import { CartenzMark } from '@/components/ui/cartenz-mark';
import { ActivityTimeline, scrollableAncestor } from '@/components/agent/activity-timeline';
import { ChatMarkdown } from '@/components/agent/chat-markdown';
import { PlanView } from '@/components/agent/plan-view';
import { ApprovalPanel } from '@/components/agent/approval-panel';
import { GUIDANCE_ANCHORS, TaskGuidanceCard } from '@/components/agent/task-guidance-card';
import { PreviewPanel } from '@/components/projects/preview-panel';
import { TaskInspector } from '@/components/agent/task-inspector';
import { BrowserPanel } from '@/components/agent/browser-panel';
import { DiffViewer } from '@/components/diff/diff-viewer';
import {
  BranchWorkspaceHeader,
  defaultEnvironment,
  isProductionEnvironment,
  tabLabel,
} from '@/components/projects/branch-workspace';
import { isActiveStatus, relativeTime } from '@/lib/format';
import type { AvailableModels, ModelPickEntry } from '@/lib/types';
import { PROVIDER_MODELS } from '@/lib/provider-models';
import { providerKeyOf } from '@/lib/providers-catalog';
import type {
  AgentCapabilities,
  AgentSession,
  ProjectDetail,
  ProjectDocument,
  ProjectEnvironment,
  TaskDetail,
  TaskDiff,
  TaskSummary,
} from '@/lib/types';

/**
 * The AI agent workspace: the primary working surface of the platform.
 *
 * Three columns. Left is a quiet list of conversations; centre is the
 * conversation itself and the primary focus — the thread of requests and
 * answers, a pending approval, the composer, then the agent activity stream, the
 * preview, the diff and the plan; right is the selected request's status, its
 * file changes and its test results. Below 1280px the task column moves under
 * the conversation, and on a phone everything stacks with the conversation and
 * composer first and the conversation list last.
 *
 * This is the one deliberately denser, tool-like screen in the portal, so the
 * header is compact: the project name at title size with a back link, rather
 * than a display-size page title, because vertical space here belongs to the
 * conversation.
 *
 * History is per *conversation*, not per request (ADR-046). Submitting a second
 * prompt continues the session you are in rather than opening a new entry in the
 * sidebar, which is how a chat assistant behaves and what a person expects. Each
 * request is still a task underneath — with its own states, tool calls and
 * approval gates — and selecting a turn in the thread is what the right-hand
 * inspector and the activity stream follow.
 */
export default function AgentWorkspacePage() {
  const { loading, user } = useRequireAuth();
  const params = useParams<{ projectId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const projectId = params.projectId;

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  /** Label of the primary (first enabled) AI provider, for the workspace badge. */
  const [primaryLabel, setPrimaryLabel] = useState<string | null>(null);
  /** User-selectable model entries for the dropdown. */
  const [available, setAvailable] = useState<AvailableModels | null>(null);
  /** The user's chosen model entry id ('auto' = use chain default). */
  const [selectedModelEntry, setSelectedModelEntry] = useState<ModelPickEntry | null>(null);
  /** The requests of the open conversation, oldest first — the thread. */
  const [thread, setThread] = useState<TaskSummary[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(searchParams.get('session'));
  /** The branch (environment) the workspace is on, from `?branch=` (an environment id). */
  const branchParamRef = useRef<string | null>(searchParams.get('branch'));
  /**
   * `?requirement=REQ-00N`: a configuration gap to draft a task from (ADR-073
   * Phase 3). Read once at mount into a ref: the parameter is cleared from the
   * address bar after drafting, and that must not re-run the project load and
   * reopen the latest conversation over the new one.
   */
  const requirementRef = useRef<string | null>(searchParams.get('requirement'));
  /** The gap prompt is drafted once per visit, never over what the person typed. */
  const gapDraftedRef = useRef(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    searchParams.get('task'),
  );
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [diff, setDiff] = useState<TaskDiff | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [environments, setEnvironments] = useState<ProjectEnvironment[]>([]);
  const [environmentId, setEnvironmentId] = useState<string>('');
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(null);
  const [documents, setDocuments] = useState<ProjectDocument[]>([]);
  const [attachedIds, setAttachedIds] = useState<Set<string>>(new Set());
  const [uploading, setUploading] = useState(false);
  /** Whether a dragged file is currently hovering the composer (ADR-030 drag-and-drop). */
  const [dragActive, setDragActive] = useState(false);
  /** Whether the composer's document list is expanded. Presentation only. */
  const [attachOpen, setAttachOpen] = useState(false);
  // From lg the conversation list and the request details are side panels the
  // person opens on demand, so the conversation has the width by default.
  const [conversationsOpen, setConversationsOpen] = useStoredFlag('cartenz.agent.conversationsOpen');
  const [detailsOpen, setDetailsOpen] = useStoredFlag('cartenz.agent.detailsOpen');
  const [browserOpen, setBrowserOpen] = useStoredFlag('cartenz.agent.browserOpen');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const moduleInputRef = useRef<HTMLInputElement>(null);

  const { events, connected } = useTaskStream(selectedTaskId);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  // The conversation box is sized to the space left under whatever sits above it
  // (header, branch row, branch card), measured rather than guessed, so the
  // composer at its foot is on screen without scrolling.
  const conversationRef = useRef<HTMLElement>(null);
  const [conversationTop, setConversationTop] = useState(104);

  const canDecide = user?.isAdmin ?? false;

  const openSession = sessions.find((entry) => entry.id === sessionId) ?? null;
  const currentEnvironment = environments.find((entry) => entry.id === environmentId) ?? null;
  const onProduction =
    project !== null && currentEnvironment !== null && isProductionEnvironment(project, currentEnvironment);
  // Odoo Online: the agent's tools reach the Development database only.
  const composerLocked = onProduction && project?.projectType === 'odoo_online';

  /**
   * Puts a conversation and the request inside it into the address bar, so a
   * reload or a shared link reopens what was being looked at.
   */
  const syncUrl = useCallback(
    (nextSessionId: string | null, nextTaskId: string | null, nextEnvironmentId?: string) => {
      const query = new URLSearchParams();
      const branch = nextEnvironmentId ?? branchParamRef.current;
      if (branch) query.set('branch', branch);
      if (nextSessionId) query.set('session', nextSessionId);
      if (nextTaskId) query.set('task', nextTaskId);
      const suffix = query.toString();
      router.replace(`/projects/${projectId}/agent${suffix ? `?${suffix}` : ''}`);
    },
    [projectId, router],
  );

  /** availableModels rarely changes — cache in sessionStorage for 5 min. */
  const getCachedAvailable = useCallback(async (): Promise<AvailableModels> => {
    const CACHE_KEY = 'cartenz:available-models';
    const TTL_MS = 5 * 60 * 1000;
    try {
      const raw = sessionStorage.getItem(CACHE_KEY);
      if (raw) {
        const { data, ts } = JSON.parse(raw) as { data: AvailableModels; ts: number };
        if (Date.now() - ts < TTL_MS) return data;
      }
    } catch { /* ignore parse errors */ }
    const data = await api.settings.availableModels();
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ data, ts: Date.now() })); } catch { /* ignore quota */ }
    return data;
  }, []);

  const loadProject = useCallback(async () => {
    try {
      const [detail, allSessions, environmentList, documentList, primary, avail] = await Promise.all([
        api.projects.get(projectId),
        api.tasks.sessions(projectId),
        api.projects.environments(projectId),
        api.documents.list(projectId),
        api.settings.primaryProvider(),
        getCachedAvailable(),
      ]);
      setProject(detail);
      setPrimaryLabel(primary?.label ?? null);
      setAvailable(avail);
      setDocuments(documentList);
      setEnvironments(environmentList);

      // The branch: from the URL, else the branch of the conversation in the
      // URL, else the default working branch (never production if avoidable).
      const requestedSession = searchParams.get('session');
      const fromSession = requestedSession
        ? allSessions.find((entry) => entry.id === requestedSession)?.environmentId
        : null;
      const branch =
        environmentList.find((entry) => entry.id === branchParamRef.current) ??
        environmentList.find((entry) => entry.id === fromSession) ??
        defaultEnvironment(detail, environmentList);
      const branchId = branch?.id ?? '';
      branchParamRef.current = branchId || null;
      setEnvironmentId((current) => current || branchId);

      const branchSessions = allSessions.filter((entry) => entry.environmentId === branchId);
      setSessions(branchSessions);

      // Open the most recent conversation of the branch by default, so
      // arriving shows where the work was left. Arriving from a configuration
      // gap (ADR-073 Phase 3) is new work, so it starts a new conversation.
      setSessionId(
        (current) =>
          current ?? (requirementRef.current ? null : (branchSessions[0]?.id ?? null)),
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The project could not be loaded.');
    }
    // Read once at mount: later URL changes are made by this page itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, getCachedAvailable]);

  /** The conversations of the open branch. */
  const loadSessions = useCallback(async () => {
    if (!environmentId) return;
    try {
      setSessions(await api.tasks.sessions(projectId, environmentId));
    } catch {
      /* keep the list that is shown */
    }
  }, [projectId, environmentId]);

  /** Switching branch: its own conversations, its newest one open. */
  const switchBranch = useCallback(
    async (nextEnvironmentId: string) => {
      if (nextEnvironmentId === environmentId) return;
      branchParamRef.current = nextEnvironmentId;
      setEnvironmentId(nextEnvironmentId);
      setSelectedTaskId(null);
      setTask(null);
      setError(null);
      try {
        const list = await api.tasks.sessions(projectId, nextEnvironmentId);
        setSessions(list);
        const next = list[0]?.id ?? null;
        setSessionId(next);
        syncUrl(next, null, nextEnvironmentId);
      } catch (caught) {
        setSessions([]);
        setSessionId(null);
        syncUrl(null, null, nextEnvironmentId);
        setError(caught instanceof ApiError ? caught.message : 'The branch could not be loaded.');
      }
    },
    [environmentId, projectId, syncUrl],
  );

  const reloadEnvironments = useCallback(async () => {
    try {
      const list = await api.projects.environments(projectId);
      setEnvironments(list);
      return list;
    } catch {
      return [];
    }
  }, [projectId]);

  /**
   * Loads the open conversation's requests. A null session is a conversation
   * that does not exist yet — the next prompt opens it — so the thread is empty
   * rather than showing someone else's.
   */
  const loadThread = useCallback(
    async (targetSessionId: string | null) => {
      if (!targetSessionId) {
        setThread([]);
        setSelectedTaskId(null);
        return;
      }
      try {
        const entries = await api.tasks.listForSession(projectId, targetSessionId);
        setThread(entries);
        setSelectedTaskId((current) => {
          // Keep the selection when it is still in this thread; otherwise follow
          // the newest turn, which is the one a person is waiting on.
          if (current && entries.some((entry) => entry.id === current)) return current;
          return entries[entries.length - 1]?.id ?? null;
        });
      } catch (caught) {
        setError(
          caught instanceof ApiError ? caught.message : 'The conversation could not be loaded.',
        );
      }
    },
    [projectId],
  );

  useEffect(() => {
    void api.agent
      .capabilities()
      .then(setCapabilities)
      .catch(() => setCapabilities(null));
  }, []);

  const loadTask = useCallback(async (taskId: string) => {
    try {
      setTask(await api.tasks.get(taskId));
    } catch {
      setTask(null);
    }
  }, []);

  useEffect(() => {
    void loadProject();
  }, [loadProject]);

  /**
   * Drafts the prompt from a `?requirement=` gap once the project (and so the
   * specification) has loaded. Runs once per visit — it must not keep
   * overwriting what the person goes on to type — and clears the query
   * parameter afterwards so a reload does not redraft over an edited prompt.
   */
  useEffect(() => {
    const requirementId = requirementRef.current;
    if (!project || !requirementId || gapDraftedRef.current) return;
    gapDraftedRef.current = true;
    const requirement = findGapRequirement(project.specification, requirementId);
    if (requirement) {
      setPrompt(gapTaskPrompt(requirement, project));
      promptRef.current?.focus();
    }
    syncUrl(sessionId, selectedTaskId);
    // Keyed on the project only: this drafts once, when the specification
    // first becomes available, and must not re-run as the session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);

  useEffect(() => {
    void loadThread(sessionId);
  }, [sessionId, loadThread]);

  useEffect(() => {
    if (selectedTaskId) void loadTask(selectedTaskId);
    else setTask(null);
    // The diff belongs to the previously selected task, so it is cleared rather
    // than shown against a different one.
    setDiff(null);
    setDiffOpen(false);
  }, [selectedTaskId, loadTask]);

  useEffect(() => {
    const box = conversationRef.current;
    if (!box) return;
    const measure = () => {
      const top = box.getBoundingClientRect().top + window.scrollY;
      setConversationTop((previous) => (Math.abs(previous - top) < 1 ? previous : Math.round(top)));
    };
    measure();
    // The branch card changes height (instance state, messages, deploy notes),
    // and so does the window; both move the box, so both re-measure.
    const observer = new ResizeObserver(measure);
    observer.observe(document.body);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [project, environmentId]);

  /** Follows the newest turn as it arrives, the way a chat window does. */
  useEffect(() => {
    // Scrolls the thread's own box only, so the page itself stays where it is.
    const box = scrollableAncestor(threadEndRef.current);
    if (box) box.scrollTop = box.scrollHeight;
  }, [thread.length]);

  /**
   * The patch is fetched once, when the task reports one exists.
   *
   * Deliberately not part of the task detail: the detail is re-fetched on every
   * realtime event, and a quarter-megabyte patch on each would be wasteful.
   */
  useEffect(() => {
    if (!selectedTaskId || !task?.hasDiff || diff !== null) return;

    let cancelled = false;
    void api.tasks
      .diff(selectedTaskId)
      .then((result) => {
        if (!cancelled) setDiff(result);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [selectedTaskId, task?.hasDiff, diff]);

  /**
   * The event stream tells the workspace when to re-read the task. Rather than
   * polling on a timer, the arrival of an event is the trigger, so the panes
   * update as the run progresses and go quiet when it settles. The thread and
   * the session list are refreshed alongside, because a finishing run changes a
   * turn's status and the conversation's last-activity time.
   */
  const latestSequence = events.length > 0 ? events[events.length - 1].sequence : 0;
  useEffect(() => {
    if (!selectedTaskId || latestSequence === 0) return;
    void loadTask(selectedTaskId);
    void loadThread(sessionId);
    void loadSessions();
  }, [latestSequence, selectedTaskId, sessionId, loadTask, loadThread, loadSessions]);

  /**
   * Sends an Odoo module (.zip) for analysis (ADR-098). The words in the composer
   * go with it as the request; with none, the server uses a plain default. The
   * agent reads the module and replies with what could be brought to this Odoo
   * Online instance, and changes nothing.
   */
  const handleModuleUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (moduleInputRef.current) moduleInputRef.current.value = '';
    if (!file) return;

    setError(null);
    setSubmitting(true);
    try {
      const created = await api.tasks.createWithModule(projectId, file, {
        prompt: prompt.trim() || undefined,
        sessionId: sessionId || undefined,
        environmentId: environmentId || undefined,
      });
      setSessionId(created.sessionId);
      setPrompt('');
      setSelectedTaskId(created.id);
      syncUrl(created.sessionId, created.id);
      await loadThread(created.sessionId);
      await loadSessions();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The module could not be uploaded.');
    } finally {
      setSubmitting(false);
      promptRef.current?.focus();
    }
  };

  const submitPrompt = async (event: React.FormEvent) => {
    event.preventDefault();
    // Only enforce the minimum length for new tasks, not replies in an open
    // conversation — a one-word reply like "YES" is a legitimate response.
    if (!sessionId && prompt.trim().length < 10) {
      setError('Describe the change in at least 10 characters.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const created = await api.tasks.create(projectId, {
        prompt: prompt.trim(),
        // Continues the open conversation. Null means none is open, and the
        // server opens one — which is the only way a new session is created.
        sessionId: sessionId || undefined,
        environmentId: environmentId || undefined,
        // ADR-088/ADR-095: every project type omits kind so the server
        // classifies the prompt itself; the toggle is retired everywhere, not
        // only on Odoo Online.
        kind: undefined,
        documentIds: attachedIds.size > 0 ? [...attachedIds] : undefined,
        modelEntryId: selectedModelEntry?.id,
        modelEntryKind: selectedModelEntry?.kind,
        modelOverride: selectedModelEntry?.modelOverride,
      });
      setSessionId(created.sessionId);
      setPrompt('');
      setAttachedIds(new Set());
      setSelectedTaskId(created.id);
      syncUrl(created.sessionId, created.id);
      await loadThread(created.sessionId);
      await loadSessions();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The task could not be created.');
    } finally {
      setSubmitting(false);
      promptRef.current?.focus();
    }
  };

  /**
   * Opens a past conversation. The thread is reloaded and the newest turn
   * selected, so the right-hand inspector and the activity stream follow what
   * is being read.
   */
  const openConversation = (nextSessionId: string | null) => {
    setSessionId(nextSessionId);
    setSelectedTaskId(null);
    setTask(null);
    syncUrl(nextSessionId, null);
  };

  const selectTurn = (taskId: string) => {
    setSelectedTaskId(taskId);
    syncUrl(sessionId, taskId);
  };

  const decide = async (decision: 'approved' | 'rejected', note?: string) => {
    if (!selectedTaskId) return;
    try {
      await api.approvals.decide(selectedTaskId, decision, note);
      await loadTask(selectedTaskId);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The decision could not be recorded.');
    }
  };

  const cancel = async () => {
    if (!selectedTaskId) return;
    try {
      await api.tasks.cancel(selectedTaskId, 'Cancelled from the agent workspace');
      await loadTask(selectedTaskId);
      await loadThread(sessionId);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The task could not be cancelled.');
    }
  };

  const toggleDocument = (documentId: string) => {
    setAttachedIds((current) => {
      const next = new Set(current);
      if (next.has(documentId)) next.delete(documentId);
      else next.add(documentId);
      return next;
    });
  };

  const handleUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    await uploadFile(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  /**
   * Uploads one file and attaches it. Shared by the file picker and the paste
   * handler so a pasted screenshot and a chosen file take the same path.
   */
  const uploadFile = async (file: File) => {
    setUploading(true);
    setError(null);
    try {
      const uploaded = await api.documents.upload(projectId, file);
      setDocuments((current) => [uploaded, ...current]);
      setAttachedIds((current) => new Set(current).add(uploaded.id));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The document could not be uploaded.');
    } finally {
      setUploading(false);
    }
  };

  /**
   * Pasting into the prompt uploads and attaches what was pasted. An image is
   * the common case (ADR-042: a screenshot or mock-up the agent can see), and a
   * non-image FILE (a PDF or a document copied from a file manager) takes the
   * same path as the upload button (ADR-030) - so the distinction between
   * "paste" and "upload" disappears. A paste that carries only text is left
   * alone, so ordinary text paste is unaffected.
   */
  const handlePaste = async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData.items);
    const imageItem = items.find((item) => item.type.startsWith('image/'));
    const fileItem = imageItem ? null : items.find((item) => item.kind === 'file');
    const item = imageItem ?? fileItem;
    if (!item) return;
    const file = item.getAsFile();
    if (!file) return;
    event.preventDefault();
    // Clipboard files often arrive named "image.png" or unnamed; give those a
    // stable, unique name so the attachment list is readable.
    const extension = file.type.split('/')[1] || 'bin';
    const named =
      file.name && file.name !== 'image.png'
        ? file
        : new File([file], `pasted-${Date.now()}.${extension}`, {
            type: file.type,
          });
    await uploadFile(named);
  };

  const removeDocument = async (documentId: string) => {
    try {
      await api.documents.remove(projectId, documentId);
      setDocuments((current) => current.filter((document) => document.id !== documentId));
      setAttachedIds((current) => {
        const next = new Set(current);
        next.delete(documentId);
        return next;
      });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The document could not be removed.');
    }
  };

  /**
   * Dragging a file (or several) anywhere over the composer and dropping it
   * uploads and attaches each one, in order, via the same `uploadFile` path as
   * the picker and the paste handler (ADR-030). `dragActive` only drives the
   * highlight, so a drag that leaves without dropping costs nothing.
   */
  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    setDragActive(true);
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    // A dragleave fires when the pointer crosses a child element too, not only
    // when it truly exits the composer - ignore those so the highlight does
    // not flicker while dragging over the textarea or the attachment chips.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  };

  const handleDrop = async (event: React.DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    setDragActive(false);
    for (const file of files) {
      await uploadFile(file);
    }
  };

  const active = useMemo(() => (task ? isActiveStatus(task.status) : false), [task]);

  /**
   * Both "new conversation" controls (the list header and the conversation
   * header) take the same path: close the open conversation, clear the draft
   * and return focus to the prompt, so the next request opens a new one.
   */
  const startNewConversation = () => {
    openConversation(null);
    setPrompt('');
    promptRef.current?.focus();
  };

  const attachedDocuments = documents.filter((document) => attachedIds.has(document.id));

  if (loading || !user) return <PageLoading />;
  // The session is known, so the page frame can exist: hold the workspace's
  // shape while the project loads rather than replacing it with a spinner.
  if (!project) return <WorkspaceSkeleton error={error} />;

  return (
    <AppShell>
      <div className="page-wide">
        {/*
          One-line header: on a working surface vertical space belongs to the
          conversation, so the back link, project name and its facts share a row.
        */}
        <header className="mb-4 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 animate-rise-in">
          <BackLink href={`/projects/${project.id}`} label="Project overview" className="mb-0" />
          <span className="text-content-subtle" aria-hidden="true">
            /
          </span>
          <h1 className="min-w-0 truncate text-headline text-content">{project.name}</h1>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-content-subtle">
            <span>{project.odooVersion ? `Odoo ${project.odooVersion}` : 'Odoo version not set'}</span>
            <span aria-hidden="true">·</span>
            <span className="hidden sm:inline">
              {project.projectType === 'odoo_online'
                ? 'Odoo Online'
                : project.repositoryUrl
                  ? 'Repository connected'
                  : 'No repository'}
            </span>
          </p>
        </header>

        {environments.length > 0 ? (
          <BranchWorkspaceHeader
            project={project}
            environments={environments}
            selectedId={environmentId || null}
            onSelect={(id) => void switchBranch(id)}
            isAdmin={user.isAdmin ?? false}
            mergeEnabled={capabilities?.git.pushEnabled ?? false}
            onEnvironmentsChanged={reloadEnvironments}
            browserOpen={browserOpen}
            onToggleBrowser={() => setBrowserOpen((open) => !open)}
            extraActions={
              <>
                <button
                  type="button"
                  onClick={() => setConversationsOpen((open) => !open)}
                  aria-pressed={conversationsOpen}
                  className={`btn-secondary hidden lg:inline-flex ${conversationsOpen ? 'bg-surface-overlay' : ''}`}
                  title="Your earlier conversations with the agent on this project"
                >
                  <PanelLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  {conversationsOpen ? 'Hide conversations' : 'Show conversations'}
                  <span className="tabular-nums text-content-subtle">{sessions.length}</span>
                </button>
                <button
                  type="button"
                  onClick={startNewConversation}
                  disabled={submitting || !sessionId}
                  className="btn-secondary"
                  title={
                    sessionId
                      ? 'Start a new conversation. The next request opens it.'
                      : 'The next request will already start a new conversation'
                  }
                >
                  <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  New conversation
                </button>
                <button
                  type="button"
                  onClick={() => setDetailsOpen((open) => !open)}
                  aria-pressed={detailsOpen}
                  className={`btn-secondary hidden ${browserOpen ? '' : 'lg:inline-flex'} ${detailsOpen ? 'bg-surface-overlay' : ''}`}
                  title="The selected request's status, changed files, validation and agent"
                >
                  {detailsOpen ? 'Hide request details' : 'Show request details'}
                  <PanelRight className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </>
            }
          />
        ) : null}

        <div
          className={`grid gap-12 lg:gap-8 ${
            browserOpen
              ? conversationsOpen
                ? 'lg:grid-cols-[224px_minmax(0,1fr)_minmax(0,1.2fr)]'
                : 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]'
              : conversationsOpen && detailsOpen
              ? 'lg:grid-cols-[224px_minmax(0,1fr)_300px]'
              : conversationsOpen
                ? 'lg:grid-cols-[224px_minmax(0,1fr)]'
                : detailsOpen
                  ? 'lg:grid-cols-[minmax(0,1fr)_300px]'
                  : 'lg:grid-cols-1'
          }`}
        >
          {/* LEFT: conversation history. Last on a phone, where the conversation comes first. */}
          <aside
            aria-label="Conversations"
            className={`order-last min-w-0 lg:order-none ${conversationsOpen ? '' : 'lg:hidden'}`}
          >
            <div className="lg:sticky lg:top-6">
              <div className="mb-2 flex items-center justify-between gap-2 pl-3">
                <h2 className="text-callout font-semibold text-content">Conversations</h2>
                <button
                  type="button"
                  onClick={startNewConversation}
                  disabled={submitting}
                  className="icon-btn h-8 w-8"
                  aria-label="New conversation"
                  title="Start a new conversation. The next request opens it."
                >
                  <Plus className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>

              {sessions.length === 0 ? (
                <EmptyState
                  compact
                  icon={MessagesSquare}
                  title="No conversations yet"
                  description="Send a request to start the first one."
                />
              ) : (
                <ul className="-mx-1 max-h-[40vh] space-y-0.5 overflow-y-auto px-1 py-1 lg:max-h-[calc(100vh-13rem)]">
                  {sessions.map((entry) => {
                    const selected = entry.id === sessionId;
                    return (
                      <li key={entry.id}>
                        <button
                          type="button"
                          onClick={() => openConversation(entry.id)}
                          aria-current={selected ? 'true' : undefined}
                          className={`w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
                            selected
                              ? 'bg-surface-raised ring-1 ring-surface-border'
                              : 'hover:bg-surface-overlay/70'
                          }`}
                        >
                          <span
                            className={`line-clamp-2 text-callout ${
                              selected ? 'font-medium text-content' : 'text-content-muted'
                            }`}
                          >
                            {entry.title ?? entry.latestPrompt ?? 'Untitled conversation'}
                          </span>
                          <span className="mt-1 flex items-center justify-between gap-2">
                            <span className="truncate text-meta text-content-subtle">
                              {entry.taskCount} request{entry.taskCount === 1 ? '' : 's'} ·{' '}
                              {relativeTime(entry.lastActivityAt)}
                            </span>
                            {entry.latestStatus ? (
                              <StatusBadge status={entry.latestStatus} className="shrink-0" />
                            ) : null}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>

          {/* CENTRE: the conversation, then the run's narration and its review. */}
          <div className="mx-auto w-full min-w-0 max-w-5xl space-y-12">
            {/*
              From lg the conversation is one viewport tall: the composer keeps its
              natural height and the thread takes whatever is left, so the chat is
              the first thing on screen rather than a strip above the composer.
              The offset is measured (see conversationTop), not a fixed 6.5rem: the
              branch row and branch card above it vary in height.
            */}
            <section
              ref={conversationRef}
              aria-labelledby="conversation-title"
              style={{ ['--conversation-top' as string]: `${conversationTop}px` }}
              className="space-y-6 lg:flex lg:h-[calc(100dvh-var(--conversation-top)-1.5rem)] lg:min-h-[30rem] lg:flex-col lg:space-y-3"
            >
              {/*
                With the browser open the column is narrow: buttons drop to icons
                (labels stay for screen readers) so the title keeps the room.
              */}
              <div className="min-w-0">
                <h2 id="conversation-title" className="truncate text-headline text-content lg:text-center">
                  {sessionId ? (openSession?.title ?? 'Current conversation') : 'New conversation'}
                </h2>
                {thread.length > 0 ? (
                  <p className="meta mt-0.5 lg:text-center">
                    {thread.length} request{thread.length === 1 ? '' : 's'}
                  </p>
                ) : null}
              </div>

              {/*
                The thread. Each turn is the prompt as asked and, for a chat
                task, the answer beneath it. Selecting a turn is what the
                activity stream and the task column follow, so a person can
                scroll back to an earlier request and still see its run.

                The person's turns sit to the right on a raised surface; the
                agent's answers sit to the left as plain prose, so the two are
                told apart by position and surface rather than by colour.
              */}
              {thread.length > 0 ? (
                <div className="-mx-2 max-h-[60vh] min-h-[16rem] space-y-6 overflow-y-auto px-2 py-1 lg:max-h-none lg:min-h-0 lg:flex-1">
                  {thread.map((turn) => {
                    const selected = turn.id === selectedTaskId;
                    return (
                      <div key={turn.id} className="space-y-4">
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => selectTurn(turn.id)}
                            aria-pressed={selected}
                            className={`block max-w-[90%] rounded-2xl rounded-br-md bg-surface-raised px-4 py-3 text-left transition-colors sm:max-w-[80%] ${
                              selected
                                ? 'ring-2 ring-accent/30'
                                : 'ring-1 ring-surface-border hover:ring-surface-strong'
                            }`}
                          >
                            <span className="block whitespace-pre-wrap break-words text-body text-content">
                              {turn.prompt}
                            </span>
                            <span className="mt-2 flex items-center justify-end gap-3">
                              <span className="mono-meta hidden sm:inline">{turn.reference}</span>
                              <StatusBadge status={turn.status} />
                            </span>
                          </button>
                        </div>

                        {turn.answer ? (
                          <div className="flex max-w-[95%] gap-3 sm:max-w-[88%]">
                            <span
                              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-raised ring-1 ring-surface-border"
                              aria-hidden="true"
                            >
                              <CartenzMark size={14} />
                            </span>
                            <div className="min-w-0 flex-1 pt-0.5">
                              <ChatMarkdown content={turn.answer} />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                  <div ref={threadEndRef} />
                </div>
              ) : sessionId ? (
                // A conversation is open but its requests have not arrived yet.
                <div className="space-y-4">
                  <Skeleton className="ml-auto h-16 w-3/5 rounded-2xl" />
                  <SkeletonText lines={3} className="max-w-xl" />
                </div>
              ) : (
                <EmptyState
                  compact
                  icon={Sparkles}
                  title="Start a conversation"
                  description={
                    onProduction
                      ? 'Ask a question about the production branch. Nothing is changed from here.'
                      : `Describe a change or ask a question. Work here stays on ${currentEnvironment ? tabLabel(project, currentEnvironment) : 'this branch'}.`
                  }
                />
              )}

              {/* What is happening with the selected request and what to do next,
                  in one coloured line, so nobody has to read the page to find out. */}
              {task ? <TaskGuidanceCard task={task} events={events} /> : null}

              {task?.pendingApproval ? (
                <div id={GUIDANCE_ANCHORS.approval} className="scroll-mt-6">
                  <ApprovalPanel
                    approval={task.pendingApproval}
                    onDecide={decide}
                    canDecide={canDecide}
                  />
                </div>
              ) : null}

              {/*
                The composer: one raised container holding the request, the
                documents attached to it and, in its footer, the quiet options
                (mode, attachments, target) beside the single Send action.
              */}
              <div
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={(event) => void handleDrop(event)}
                className="relative"
              >
                {dragActive ? (
                  <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-card border-2 border-dashed border-accent bg-accent/5">
                    <p className="text-callout font-medium text-accent">
                      Drop to attach · README, DOC/DOCX, PPTX, PDF, Markdown, images
                    </p>
                  </div>
                ) : null}
                <form
                  onSubmit={submitPrompt}
                  className="rounded-card border border-surface-border bg-surface-raised transition-colors focus-within:border-accent/50 focus-within:ring-4 focus-within:ring-accent/10"
                >
                  <label htmlFor="prompt" className="sr-only">
                    Development request
                  </label>
                  <textarea
                    id="prompt"
                    ref={promptRef}
                    rows={2}
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    onKeyDown={(event) => {
                      // Submit on Ctrl/Cmd+Enter: the field is multi-line, so Enter
                      // must insert a newline rather than sending.
                      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                        void submitPrompt(event as unknown as React.FormEvent);
                      }
                    }}
                    onPaste={(event) => void handlePaste(event)}
                    disabled={composerLocked}
                    placeholder={
                      composerLocked
                        ? 'The agent works on the Development database. Open the Development tab to make a request.'
                        : onProduction
                          ? 'Ask about the production branch. Changes are made on another branch and deployed.'
                          : 'What can I help you with? Prompt your project to build a feature or fix something.'
                    }
                    className="block min-h-[4.5rem] w-full resize-none rounded-t-card bg-transparent px-4 pb-2 pt-4 text-body text-content placeholder:text-content-subtle focus:outline-none focus-visible:ring-0 focus-visible:ring-offset-0 sm:px-5"
                  />

                  {attachedDocuments.length > 0 ? (
                    <ul className="flex flex-wrap gap-2 px-4 pb-3 sm:px-5" aria-label="Attached documents">
                      {attachedDocuments.map((document) => (
                        <li
                          key={document.id}
                          className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-surface-overlay py-1 pl-2.5 pr-1 text-content-muted"
                        >
                          <DocumentIcon mimeType={document.mimeType} />
                          <span className="min-w-0 truncate font-mono text-caption">{document.filename}</span>
                          <button
                            type="button"
                            onClick={() => toggleDocument(document.id)}
                            className="rounded-md p-0.5 text-content-subtle transition-colors hover:bg-surface-raised hover:text-content"
                            aria-label={`Detach ${document.filename}`}
                          >
                            <X className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {attachOpen ? (
                    <div className="animate-rise-in border-t border-surface-border px-4 py-4 sm:px-5">
                      <div className="mb-3 flex items-center justify-between gap-3">
                        <p className="text-callout font-medium text-content">
                          Documents and images{' '}
                          <span className="font-normal text-content-subtle">
                            · {attachedIds.size} selected
                          </span>
                        </p>
                        <label className="btn-ghost btn-sm shrink-0 cursor-pointer">
                          {uploading ? (
                            <Spinner className="h-3.5 w-3.5" />
                          ) : (
                            <Upload className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                          )}
                          {uploading ? 'Uploading…' : 'Upload file'}
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept=".md,.markdown,.txt,.pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.gif,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation,image/png,image/jpeg,image/webp,image/gif"
                            onChange={handleUpload}
                            disabled={uploading}
                            className="hidden"
                          />
                        </label>
                      </div>

                      {documents.length === 0 ? (
                        <p className="text-callout text-content-muted">
                          No documents yet. Upload a PRD and the agent will read it when you send a
                          request.
                        </p>
                      ) : (
                        <ul className="-mx-2 max-h-56 space-y-0.5 overflow-y-auto">
                          {documents.map((document) => (
                            <li
                              key={document.id}
                              className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface-overlay/70"
                            >
                              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                                <input
                                  type="checkbox"
                                  checked={attachedIds.has(document.id)}
                                  onChange={() => toggleDocument(document.id)}
                                />
                                <DocumentIcon mimeType={document.mimeType} />
                                <span className="min-w-0 truncate font-mono text-caption text-content">
                                  {document.filename}
                                </span>
                                {document.mimeType.startsWith('image/') ? (
                                  <span className="hidden shrink-0 text-meta text-content-subtle sm:inline">
                                    Image
                                  </span>
                                ) : null}
                                <span className="shrink-0 text-meta tabular-nums text-content-subtle">
                                  {Math.max(1, Math.round(document.byteSize / 1024))} KB
                                </span>
                              </label>
                              <button
                                type="button"
                                onClick={() => removeDocument(document.id)}
                                className="icon-btn h-7 w-7 shrink-0 hover:text-state-failure"
                                title="Delete document"
                                aria-label={`Delete ${document.filename}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      <p className="field-hint mt-3">
                        Markdown, plain text, PDF, DOCX and images (PNG, JPEG, WebP, GIF). Documents up
                        to 10 MiB, images up to 5 MiB. You can also paste a screenshot straight into the
                        request.
                      </p>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 border-t border-surface-border px-3 py-2.5 sm:px-4">
                    {/* ADR-088/ADR-095: every project type now classifies an
                        unlabelled prompt itself rather than defaulting to
                        Change, so this toggle - a control for a choice the
                        server makes on its own - is retired everywhere, not
                        only on Odoo Online. */}

                    <button
                      type="button"
                      onClick={() => setAttachOpen((open) => !open)}
                      aria-expanded={attachOpen}
                      className={`btn-ghost btn-sm ${attachOpen ? 'bg-surface-overlay text-content' : ''}`}
                      title="Attach documents or images"
                    >
                      <Paperclip className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                      <span className="hidden sm:inline">Attach</span>
                      {attachedIds.size > 0 ? (
                        <span className="tabular-nums text-content">{attachedIds.size}</span>
                      ) : null}
                    </button>

                    {/* ADR-098: Odoo Online only, the one mode the module tools exist in. */}
                    {project.projectType === 'odoo_online' ? (
                      <>
                        <input
                          ref={moduleInputRef}
                          type="file"
                          accept=".zip,application/zip,application/x-zip-compressed"
                          onChange={(event) => void handleModuleUpload(event)}
                          className="hidden"
                          aria-label="Odoo module (.zip)"
                        />
                        <button
                          type="button"
                          onClick={() => moduleInputRef.current?.click()}
                          disabled={submitting || composerLocked}
                          className="btn-ghost btn-sm"
                          title="Upload an Odoo module (.zip). The agent reads it and reports what could be brought to this Odoo Online instance. Nothing is changed."
                        >
                          <Package className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                          <span className="hidden sm:inline">Module</span>
                        </button>
                      </>
                    ) : null}

                    {/* ADR-021/038: Odoo Online always carries exactly one
                        placeholder environment with nothing real to pick -
                        there is no repository, so no branch a choice could
                        route to (see tasks.service.ts/projects.service.ts).
                        Hidden there for the same reason the Chat/Change
                        toggle is (ADR-088): a control with one meaningless
                        option is not a choice, it is noise. */}
                    {/* The branch is chosen by the tabs above, not per request. */}
                    {currentEnvironment && project.projectType !== 'odoo_online' ? (
                      <span
                        className="inline-flex max-w-[14rem] items-center gap-1 truncate text-meta text-content-subtle"
                        title="Switch branch with the tabs at the top"
                      >
                        {onProduction ? 'Question about' : 'Working on'}{' '}
                        <span className="font-medium text-content-muted">
                          {tabLabel(project, currentEnvironment)}
                        </span>
                      </span>
                    ) : null}

                    {/* Model selector — only shown when admin has enabled picks */}
                    {available && (available.rows.length + available.combos.length) > 0 ? (
                      <div className="flex items-center gap-1.5">
                        <Zap className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                        <select
                          value={selectedModelEntry
                            ? selectedModelEntry.modelOverride
                              ? `row:${selectedModelEntry.id}:${selectedModelEntry.modelOverride}`
                              : `combo:${selectedModelEntry.id}`
                            : 'auto'}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === 'auto') {
                              setSelectedModelEntry(null);
                            } else if (val.startsWith('combo:')) {
                              const id = val.slice(6);
                              const combo = available.combos.find((c) => c.id === id);
                              setSelectedModelEntry({ kind: 'combo', id, label: combo?.displayLabel ?? combo?.name ?? id });
                            } else {
                              const [, rowId, modelId] = val.split(':');
                              const row = available.rows.find((r) => r.id === rowId);
                              const provKey = row ? providerKeyOf(row) : '';
                              const catalogue = PROVIDER_MODELS[provKey];
                              const modelName = catalogue?.models.find((m) => m.id === modelId)?.name ?? modelId;
                              setSelectedModelEntry({ kind: 'row', id: rowId, label: modelName, modelOverride: modelId });
                            }
                          }}
                          className="h-7 max-w-[12rem] truncate rounded-lg border border-surface-border bg-surface-raised px-2 text-meta text-content transition-colors hover:border-surface-strong focus:outline-none"
                          title="Choose model"
                        >
                          <option value="auto">Auto{primaryLabel ? ` (${primaryLabel})` : ''}</option>
                          {available.rows.map((row) => {
                            const provKey = providerKeyOf(row);
                            const catalogue = PROVIDER_MODELS[provKey];
                            const allModels = catalogue?.models ?? (row.model ? [{ id: row.model, name: row.model }] : []);
                            // Admin can restrict which models are shown
                            const models = row.allowedModels && row.allowedModels.length > 0
                              ? allModels.filter((m) => row.allowedModels.includes(m.id))
                              : allModels;
                            if (models.length === 0) return null;
                            return (
                              <optgroup key={row.id} label={row.displayLabel ?? row.label}>
                                {models.map((m) => (
                                  <option key={m.id} value={`row:${row.id}:${m.id}`}>
                                    {m.name}
                                  </option>
                                ))}
                              </optgroup>
                            );
                          })}
                          {available.combos.length > 0 ? (
                            <optgroup label="Combos">
                              {available.combos.map((combo) => (
                                <option key={combo.id} value={`combo:${combo.id}`}>
                                  {combo.displayLabel ?? combo.name}
                                </option>
                              ))}
                            </optgroup>
                          ) : null}
                        </select>
                      </div>
                    ) : primaryLabel ? (
                      <span
                        className="hidden items-center gap-1 rounded-full bg-surface-overlay px-2.5 py-1 text-meta text-content-muted sm:inline-flex"
                        title="Active AI provider"
                      >
                        <Zap className="h-3 w-3 text-accent" aria-hidden="true" />
                        {primaryLabel}
                      </span>
                    ) : null}

                    <div className="ml-auto flex items-center gap-3">
                      {null /* primary label shown above */}
                      <button
                        type="submit"
                        disabled={submitting || composerLocked}
                        className="btn-primary btn-sm"
                        title="Send (⌘ or Ctrl + Enter)"
                      >
                        {submitting ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : (
                          <ArrowUp className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                        )}
                        {submitting ? 'Sending' : 'Send'}
                      </button>
                    </div>
                  </div>
                </form>

                <p className="mt-2 px-1 text-caption text-content-subtle">
                  The agent decides from your prompt whether this is a question or a change: a
                  change plans first and waits for your approval, a question may ask for approval
                  only if it ends up writing something.
                  {capabilities && !capabilities.git.pushEnabled
                    ? ' This server cannot push: the branch stays in the workspace for review.'
                    : null}
                  {onProduction
                    ? ' This is the production branch: the agent answers questions and changes nothing.'
                    : null}
                </p>
              </div>

              {error ? <Alert tone="error">{error}</Alert> : null}
            </section>

            {/* A scrolling log beside other content: the one region here that is boxed. */}
            <section
              id={GUIDANCE_ANCHORS.activity}
              aria-labelledby="activity-title"
              className="panel scroll-mt-6 overflow-hidden"
            >
              <div className="panel-header">
                <div className="flex min-w-0 items-baseline gap-3">
                  <h2 id="activity-title" className="text-headline text-content">
                    Activity
                  </h2>
                  {task ? (
                    <div className="hidden min-w-0 flex-col items-end sm:flex">
                      <span className="mono-meta truncate">{task.reference}</span>
                      {task.modelCalls.length > 0 ? (
                        <span className="mt-0.5 text-[10px] text-content-subtle">
                          via {task.modelCalls[0].providerId}/{task.modelCalls[0].model}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <StatusDot tone={connected ? 'success' : 'idle'} size="small" className="shrink-0">
                  {connected ? 'Live' : 'Offline'}
                </StatusDot>
              </div>
              <div className="max-h-[46vh] overflow-y-auto border-t border-surface-border">
                <ActivityTimeline events={events} />
              </div>
            </section>

            {task?.hasDiff && selectedTaskId ? (
              <PreviewPanel projectId={projectId} taskId={selectedTaskId} hasDiff={task.hasDiff} />
            ) : null}

            {task?.hasDiff ? (
              <section id={GUIDANCE_ANCHORS.changes} aria-labelledby="diff-title" className="scroll-mt-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h2 id="diff-title" className="text-headline text-content">
                      Review changes
                    </h2>
                    {task.diffStats ? (
                      <p className="mt-1 flex flex-wrap items-center gap-x-2 text-meta text-content-subtle">
                        <span>
                          {task.diffStats.filesChanged} file
                          {task.diffStats.filesChanged === 1 ? '' : 's'}
                        </span>
                        <span className="font-mono text-caption tabular-nums">
                          <span className="text-state-success">+{task.diffStats.linesAdded}</span>{' '}
                          <span className="text-state-failure">-{task.diffStats.linesRemoved}</span>
                        </span>
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => setDiffOpen((open) => !open)}
                    aria-expanded={diffOpen}
                    className="btn-secondary btn-sm"
                  >
                    {diffOpen ? 'Hide diff' : 'Show diff'}
                  </button>
                </div>

                {diffOpen ? (
                  <div className="mt-5 animate-fade-in">
                    {diff === null ? (
                      <SkeletonText lines={6} />
                    ) : diff.patch ? (
                      <>
                        <p className="mono-meta mb-3 break-all">
                          {diff.branch} against {diff.baseCommit?.slice(0, 12)}
                        </p>
                        <div className="max-h-[70vh] overflow-y-auto">
                          <DiffViewer
                            patch={diff.patch}
                            truncated={diff.stats?.patchTruncated ?? false}
                          />
                        </div>
                      </>
                    ) : (
                      <p className="py-6 text-center text-callout text-content-subtle">
                        No diff was recorded for this task.
                      </p>
                    )}
                  </div>
                ) : null}
              </section>
            ) : null}

            {task?.plan ? (
              <div id={GUIDANCE_ANCHORS.plan} className="scroll-mt-6">
                <PlanView plan={task.plan} />
              </div>
            ) : null}
          </div>

          {/* RIGHT: the selected request's outcome. Under the conversation below lg. */}
          {browserOpen ? (
            <BrowserPanel
              projectId={project.id}
              odooOnline={project.projectType === 'odoo_online'}
              initialUrl={odooUrlOf(project)}
              onClose={() => setBrowserOpen(false)}
            />
          ) : null}
          <aside
            aria-labelledby="request-title"
            className={`min-w-0 ${detailsOpen && !browserOpen ? '' : 'lg:hidden'}`}
          >
            <div className="mb-5 flex items-center justify-between gap-3">
              <h2 id="request-title" className="text-headline text-content">
                Request
              </h2>
              {task && active ? (
                <button type="button" onClick={() => void cancel()} className="btn-secondary btn-sm">
                  Cancel task
                </button>
              ) : null}
            </div>
            <TaskInspector task={task} />
          </aside>
        </div>
      </div>
    </AppShell>
  );
}

/** The project's own Odoo address, if it has one, for the browser panel to open first. */
function odooUrlOf(project: ProjectDetail): string | null {
  const api = project.connections.find((c) => c.connectionType === 'odoo_api');
  const apiUrl = typeof api?.metadata.url === 'string' ? api.metadata.url : null;
  return apiUrl ?? project.connectedInstance?.url ?? project.provisioning.url ?? null;
}

/**
 * A boolean remembered in this browser, such as whether a side panel is open.
 * Storage can be unavailable (private window, blocked site data), so every
 * access is guarded and the flag falls back to closed.
 */
function useStoredFlag(key: string) {
  const [value, setValue] = useState(() => {
    try {
      return window.localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(key, value ? '1' : '0');
    } catch {
      // Not remembered this time; the panel still works.
    }
  }, [key, value]);
  return [value, setValue] as const;
}

function DocumentIcon({ mimeType }: { mimeType: string }) {
  const Icon = mimeType.startsWith('image/') ? ImageIcon : FileText;
  return <Icon className="h-4 w-4 shrink-0 text-content-subtle" strokeWidth={1.75} aria-hidden="true" />;
}

/**
 * The workspace's shape while the project loads: header, conversation list,
 * thread and composer as placeholders, so nothing jumps when it arrives. A
 * load failure is shown in place, since the project will not arrive.
 */
function WorkspaceSkeleton({ error }: { error: string | null }) {
  return (
    <AppShell>
      <div className="page-wide">
        <div className="mb-8 space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-7 w-72 max-w-full" />
          <Skeleton className="h-3.5 w-96 max-w-full" />
        </div>
        {error ? (
          <div className="mb-8">
            <Alert tone="error">{error}</Alert>
          </div>
        ) : null}
        <div className="mx-auto max-w-5xl space-y-6">
          <Skeleton className="ml-auto h-16 w-3/5 rounded-2xl" />
          <SkeletonText lines={4} className="max-w-xl" />
          <Skeleton className="h-40 w-full rounded-card" />
        </div>
      </div>
    </AppShell>
  );
}
