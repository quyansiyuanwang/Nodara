/**
 * Studio entry point.
 *
 * Wiring only: connect, discover, render, execute. Everything with real logic
 * lives in `runtime/`, `model/` or `ui/`.
 */

import "./styles.css";

import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { createElement, FolderOpen, Download, Undo2, Redo2, Pause, Play, StepForward, Square, RotateCcw, Scan, Workflow as GraphIcon, MailPlus, Plus, Minus, Network } from "lucide";
import { isScreenshotMailGoal, screenshotMailWorkflow } from "./model/screenshot-mail";

import {
  applyStaticTranslations,
  localizeDescriptor,
  localizeDiagnostic,
  localizeProblem,
  t,
  toggleLocale,
} from "./i18n";
import { pruneWorkflowGroups } from "./model/groups";
import { WorkflowHistory } from "./model/history";
import { loadDraft, saveDraft } from "./model/draft";
import {
  applyTheme,
  storedTheme,
  THEME_PRESETS,
} from "./model/visuals";
import {
  applyWorkflow,
  emptyWorkflow,
  localProblems,
  starterWorkflow,
  nodeTypeAdmission,
  migrateLegacyWorkflow,
  workflowAdmission,
  WORKFLOW_SCHEMA_PATH,
} from "./model/workflow";
import { defaultRuntimeBaseUrl, RuntimeClient, RuntimeError } from "./runtime/client";
import {
  Diagnostic,
  NodeDescriptor,
  RunStatus,
  Workflow,
} from "./runtime/types";
import { AgentPanel } from "./ui/agent-panel";
import type { AgentStreamEvent, AgentSubmitRequest, AgentTurnResponse } from "./ui/agent-panel";
import { AuditContext, AuditPanel } from "./ui/audit-panel";
import { Canvas } from "./ui/canvas";
import { EventLog } from "./ui/event-log";
import { DrawerGroup, FeatureRegistry } from "./ui/feature-registry";
import { ExtensionPanel } from "./ui/extension-panel";
import { Inspector } from "./ui/inspector";
import { Palette } from "./ui/palette";
import { RegionPicker } from "./ui/region-picker";
import { installResizer } from "./ui/resizer";
import { RunDialog } from "./ui/run-dialog";
import { RunPanel } from "./ui/run-panel";
import { parseSubworkflow } from "./ui/subworkflow-view";
import { deriveRunControls, RunBlockReason, RunControls, ValidationState } from "./ui/run-controls";
import {
  annotateToolbarShortcuts,
  buttonIdFor,
  installShortcuts,
  TOOLBAR_COMMANDS,
} from "./ui/shortcuts";

function element<T extends Element = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing element #${id}`);
  return found as unknown as T;
}

applyStaticTranslations();

const restoredDraft = loadDraft();
const DRAWER_TAB_KEY = "nodara.drawer.tab";

function storedDrawerTab(): string {
  try {
    return localStorage.getItem(DRAWER_TAB_KEY) ?? "events";
  } catch {
    return "events";
  }
}

class Studio {
  private readonly client = new RuntimeClient(defaultRuntimeBaseUrl());

  /**
   * The editor mutates this object in place rather than replacing it, because
   * the canvas, inspector and event log all hold a reference to it.
   */
  private readonly workflow: Workflow = restoredDraft ?? starterWorkflow();

  private descriptors = new Map<string, NodeDescriptor>();
  private diagnostics: Diagnostic[] = [];
  private runId: string | null = null;
  private closeStream: (() => void) | null = null;
  private validateToken = 0;
  private validationTimer: number | null = null;
  private validationState: ValidationState = "unknown";
  private workflowRevision = 0;
  private auditToken = 0;
  private auditScope: string | undefined | null;
  private auditRefreshTimer: number | null = null;
  private runsToken = 0;
  private extensionsToken = 0;
  private lastAgentPollError: string | null = null;
  private auditApprovalId: string | null = null;
  private connected = false;
  private currentRunStatus: RunStatus | null = null;
  private runStarting = false;
  private readonly runOverrides = new Map<string, unknown>();
  private readonly agentTraceBySession = new Map<string, unknown[]>();
  private controls: RunControls = deriveRunControls(null, false, "unknown", 0);

  /**
   * Every toolbar button resolves to one of these commands, and every keyboard
   * shortcut dispatches the same id, so a key can never do something its button
   * does not.
   */
  private readonly commands: Record<string, () => void> = {
    new: () => this.newWorkflow(),
    import: () => element<HTMLInputElement>("file-input").click(),
    export: () => this.exportWorkflow(),
    undo: () => this.undo(),
    redo: () => this.redo(),
    validate: () => void this.validate(true),
    run: () => this.runOrContinue(),
    restart: () => void this.restart(),
    runOptions: () => this.runDialog.open(),
    pause: () => void this.control("pause"),
    resume: () => void this.control("resume"),
    step: () => void this.stepRun(),
    cancel: () => void this.control("cancel"),
  };

  private readonly palette: Palette;
  private readonly canvas: Canvas;
  private activeCanvas: Canvas;
  private readonly inspector: Inspector;
  private readonly log: EventLog;
  private readonly agents: AgentPanel;
  private readonly audit: AuditPanel;
  private readonly runsPanel: RunPanel;
  private readonly extensionsPanel: ExtensionPanel;
  private readonly runDialog: RunDialog;
  private readonly regionPicker: RegionPicker;
  private readonly subworkflowPanel: HTMLElement;
  private subworkflowCanvas: Canvas | null = null;
  private subworkflowLevels: Array<{ workflow: Workflow; title: string; nodeId: string }> = [];
  private subworkflowDrag: { startX: number; startY: number; left: number; top: number } | null = null;
  private readonly features = new FeatureRegistry();
  private activeTab = storedDrawerTab();
  private agentPoll: number | null = null;
  private stepStarting = false;
  private history!: WorkflowHistory;
  private historyTimer: number | null = null;

  constructor() {
    const canvasElement = element<SVGSVGElement>("canvas");

    this.canvas = new Canvas(canvasElement, this.workflow, {
      onChange: () => this.workflowChanged(),
      onSelect: () => this.renderInspector(),
      onStatus: (message) => this.pushLocal(message),
      descriptorFor: (nodeType) => this.descriptors.get(nodeType),
      onViewChange: (scale) => this.updateZoomLabel(scale),
      onActivate: () => {
        this.activeCanvas = this.canvas;
      },
      onOpenSubworkflow: (nodeId) => this.openSubworkflow(nodeId),
    });
    this.activeCanvas = this.canvas;
    this.subworkflowPanel = element("subworkflow-panel");
    // The canvas must exist before the palette can call back into it, so the
    // palette is constructed with a lazy reference rather than a captured value.
    this.palette = new Palette(element("palette"), {
      onAdd: (descriptor) => this.activeCanvas.addNodeAtViewportCenter(descriptor),
      onDragStart: (descriptor, event) => this.activeCanvas.beginPaletteDrag(descriptor, event),
      allowed: (descriptor) =>
        nodeTypeAdmission(this.activeWorkflow(), descriptor.node_type),
    });
    this.regionPicker = new RegionPicker(
      element<HTMLDialogElement>("region-picker"),
      this.client,
    );
    this.inspector = new Inspector(
      element("inspector"),
      this.workflow,
      (nodeType) => this.descriptors.get(nodeType),
      {
        onChange: () => this.workflowChanged(),
        getRunOverride: (name) => this.runOverrides.get(name),
        setRunOverride: (name, value) => this.runOverrides.set(name, value),
        clearRunOverride: (name) => this.runOverrides.delete(name),
        pickCaptureRegion: () => this.regionPicker.pick(),
        onSelectNodes: (nodeIds) => this.canvas.selectNodes(nodeIds),
      },
    );
    this.log = new EventLog(
      element("events"),
      this.canvas,
      (runId, artifactId) => this.client.artifactUrl(runId, artifactId),
      element<HTMLElement>("events-count"),
      (follow) => {
        element<HTMLInputElement>("events-follow").checked = follow;
      },
    );
    this.agents = new AgentPanel(element("agent"), {
      onSubmit: (request, turnId, onEvent) => this.submitAgent(request, turnId, onEvent),
      onStopGeneration: (turnId) => this.stopAgentTurn(turnId),
      onCredentialGet: (profileId) => this.getAgentCredential(profileId),
      onCredentialSet: (profileId, secret) => this.setAgentCredential(profileId, secret),
      onCredentialDelete: (profileId) => this.deleteAgentCredential(profileId),
      getCurrentWorkflow: () => this.workflow,
      onDecide: (sessionId, approvalId, approve) =>
        void this.decideApproval(sessionId, approvalId, approve),
      onLoadPlan: (sessionId) => this.loadPlan(sessionId),
      onOpenRun: (runId) => void this.openRun(runId),
      onOpenAudit: (runId) => void this.openRun(runId, "audit"),
      onResumeRun: (runId) => void this.resumeRun(runId),
      onValidatePlan: (workflow) => this.client.validate(workflow),
      onRunPlan: (workflow, sessionId, mode) =>
        this.runAgentPlan(workflow, sessionId, mode),
      onObserveScreen: (sessionId, mode) => this.observeScreen(sessionId, mode),
      listArtifacts: (runId) => this.client.listArtifacts(runId),
      artifactUrl: (runId, artifactId) => this.client.artifactUrl(runId, artifactId),
    }, isTauri());
    this.audit = new AuditPanel(element("audit"), (runId, id) => this.client.artifactUrl(runId, id));
    this.runsPanel = new RunPanel(element("runs"), {
      onOpenRun: (runId) => void this.openRun(runId),
    });
    this.extensionsPanel = new ExtensionPanel(element("extensions"));
    this.runDialog = new RunDialog(
      element<HTMLDialogElement>("run-dialog"),
      this.workflow,
      {
        onRun: () => void this.run(),
        getOverride: (name) => this.runOverrides.get(name),
        setOverride: (name, value) => this.runOverrides.set(name, value),
        clearOverride: (name) => this.runOverrides.delete(name),
      },
    );
    this.history = new WorkflowHistory(JSON.stringify(this.workflow));

    this.registerBuiltinFeatures();
    this.renderFeatureTabs();
    this.showTab(this.activeTab);
    this.bindToolbar();
    this.bindResizers();
    this.bindSubworkflowPanel();
    this.canvas.fitToContent();
    this.updateHistoryControls();
    this.renderInspector();
    this.renderWorkspace();
    this.setStatus(null);
    if (restoredDraft) this.pushLocal(t("status.draftRestored"));
  }

  async start(): Promise<void> {
    await this.connect();
    // The runtime may be started after the Studio; poll so the UI heals itself.
    window.setInterval(() => void this.connect(true), 5000);
  }

  private async connect(quiet = false): Promise<void> {
    const badge = element("connection");
    try {
      const health = await this.client.health();
      const plugins = await this.client.plugins();
      const extensions = await this.client.extensions();
      const descriptors = await this.client.nodeTypes();
      const firstConnection = !this.connected;
      this.connected = true;
      const localized = descriptors.map(localizeDescriptor);
      this.descriptors = new Map(localized.map((descriptor) => [descriptor.node_type, descriptor]));
      this.palette.setDescriptors(localized);
      this.extensionsPanel.setExtensions(extensions);

      const failed = plugins.failures.length;
      badge.textContent = t(failed ? "toolbar.nodeSummaryFailed" : "toolbar.nodeSummary", {
        nodes: health.node_types,
        plugins: plugins.plugins.length,
        failed,
      });
      badge.className = `connection connection--${failed ? "warn" : "ok"}`;
      badge.title = plugins.failures
        .map((failure) => `${failure.id}: ${failure.message}`)
        .join("\n");
      this.renderWorkspace();
      if (firstConnection) {
        this.scheduleValidation(0);
      } else if (!quiet) {
        this.scheduleValidation(350);
      }
    } catch (error) {
      this.connected = false;
      badge.textContent = t("toolbar.runtimeUnreachable");
      badge.className = "connection connection--error";
      badge.title = (error as Error).message;
      this.setValidationState(
        "unavailable",
        t("validation.runtimeUnavailable"),
      );
    }
  }

  private registerBuiltinFeatures(): void {
    const panels = [
      ["events", "tabs.events", "panel-events", "observe", 10],
      ["runs", "tabs.runs", "panel-runs", "observe", 20],
      ["audit", "tabs.audit", "panel-audit", "observe", 30],
      ["agent", "tabs.agent", "panel-agent", "agent", 40],
      ["problems", "tabs.problems", "panel-problems", "flow", 50],
      ["json", "tabs.json", "panel-json", "flow", 60],
      ["extensions", "tabs.extensions", "panel-extensions", "tools", 70],
    ] as const;
    for (const [id, labelKey, panelId, group, order] of panels) {
      this.features.registerPanel({ id, labelKey, panelId, group, order });
    }
  }

  private renderFeatureTabs(): void {
    const nav = element("drawer-tabs");
    nav.replaceChildren();
    const groups: Array<[DrawerGroup, string]> = [
      ["observe", "tabs.groupObserve"],
      ["agent", "tabs.groupAgent"],
      ["flow", "tabs.groupFlow"],
      ["tools", "tabs.groupTools"],
    ];
    for (const [group, labelKey] of groups) {
      const features = this.features.panels().filter((feature) => feature.group === group);
      if (features.length === 0) continue;
      const cluster = document.createElement("div");
      cluster.className = "tab-cluster";
      const label = document.createElement("span");
      label.className = "tab-cluster__label";
      label.textContent = t(labelKey);
      const items = document.createElement("div");
      items.className = "tab-cluster__items";
      for (const feature of features) {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = `tab${feature.id === this.activeTab ? " tab--active" : ""}`;
        tab.dataset.tab = feature.id;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-selected", String(feature.id === this.activeTab));
        const text = document.createElement("span");
        text.className = "tab__label";
        text.textContent = t(feature.labelKey);
        const badge = document.createElement("span");
        badge.className = "tab__badge";
        badge.hidden = true;
        tab.append(text, badge);
        items.appendChild(tab);
      }
      cluster.append(label, items);
      nav.appendChild(cluster);
    }
  }

  private setTabBadge(name: string, value: string, tone: "default" | "warn" | "error" = "default"): void {
    const tab = document.querySelector<HTMLButtonElement>(`.tab[data-tab="${name}"]`);
    const badge = tab?.querySelector<HTMLElement>(".tab__badge");
    if (!tab || !badge) return;
    badge.hidden = value === "";
    badge.textContent = value;
    badge.dataset.tone = tone;
    tab.dataset.badge = value;
  }

  private bindToolbar(): void {
    // One click handler per toolbar command, plus the keyboard layer that
    // dispatches the very same command ids. The toolbar then advertises the key
    // that fires each button.
    for (const { command, buttonId } of TOOLBAR_COMMANDS) {
      element(buttonId).addEventListener("click", () => this.runCommand(command));
    }
    installShortcuts({
      isEnabled: (command) => this.isCommandEnabled(command),
      invoke: (command) => this.runCommand(command),
    });
    annotateToolbarShortcuts();
    for (const button of document.querySelectorAll<HTMLButtonElement>(".pane-switch button")) {
      button.onclick = () => {
        document.querySelector<HTMLElement>(".workspace")!.dataset.pane = button.dataset.pane;
        for (const item of document.querySelectorAll(".pane-switch button")) item.setAttribute("aria-pressed", String(item === button));
      };
    }
    for (const [id, glyph] of [["btn-import", FolderOpen], ["btn-export", Download], ["btn-undo", Undo2], ["btn-redo", Redo2], ["btn-restart", RotateCcw], ["btn-pause", Pause], ["btn-resume", Play], ["btn-step", StepForward], ["btn-cancel", Square], ["canvas-zoom-in", Plus], ["canvas-zoom-out", Minus], ["canvas-fit", Scan], ["canvas-layout", Network]] as const) {
      const button = element<HTMLButtonElement>(id);
      button.title ||= button.textContent!.trim();
      button.setAttribute("aria-label", button.title);
      button.classList.add("tool-icon");
      button.replaceChildren(createElement(glyph, {width: 15, height: 15}));
    }
    element("btn-run").prepend(createElement(Play, {width: 13, height: 13}));
    element("canvas-recipe").prepend(createElement(MailPlus, {width: 14, height: 14}));
    element("canvas-name").before(createElement(GraphIcon, {width: 15, height: 15}));
    element("canvas-recipe").addEventListener("click", () => {
      this.showTab("agent");
      this.agents.suggestScreenshotMail();
    });

    element<HTMLInputElement>("event-filter").addEventListener("input", (event) => {
      this.log.filter((event.target as HTMLInputElement).value);
    });
    element<HTMLInputElement>("events-follow").addEventListener("change", (event) => {
      this.log.setFollow((event.target as HTMLInputElement).checked);
    });
    element("events-clear").addEventListener("click", () => this.log.clear());

    element("btn-language").addEventListener("click", () => {
      toggleLocale();
      window.location.reload();
    });

    const themeSelect = element<HTMLSelectElement>("theme-select");
    for (const theme of THEME_PRESETS) {
      const option = document.createElement("option");
      option.value = theme.id;
      option.textContent = t(theme.labelKey);
      themeSelect.appendChild(option);
    }
    themeSelect.value = storedTheme();
    themeSelect.addEventListener("change", () => {
      applyTheme(themeSelect.value as ReturnType<typeof storedTheme>);
    });

    const fileInput = element<HTMLInputElement>("file-input");
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        this.replaceWorkflow(JSON.parse(await file.text()) as Workflow);
      } catch (error) {
        this.pushLocal(t("status.couldNotImport", { message: (error as Error).message }));
      } finally {
        fileInput.value = "";
      }
    });

    element("validation-status").addEventListener("click", () => this.showTab("problems"));
    element("canvas-zoom-out").addEventListener("click", () => this.canvas.zoomOut());
    element("canvas-zoom-in").addEventListener("click", () => this.canvas.zoomIn());
    element("canvas-zoom-level").addEventListener("click", () => this.canvas.resetView());
    element("canvas-fit").addEventListener("click", () => this.canvas.fitToContent());
    element("canvas-layout").addEventListener("click", () => this.canvas.autoLayout());

    element<HTMLInputElement>("palette-filter").addEventListener("input", (event) => {
      this.palette.filter((event.target as HTMLInputElement).value);
    });

    for (const tab of document.querySelectorAll<HTMLButtonElement>(".tab")) {
      tab.addEventListener("click", () => {
        const name = tab.dataset.tab ?? "events";
        this.showTab(name);
      });
    }

    element("audit-refresh").addEventListener("click", () => void this.refreshAudit());
    element("audit-approval").addEventListener("click", () => {
      const id = element("audit-approval").dataset.session;
      this.auditApprovalId = element("audit-approval").dataset.approval ?? null;
      if (id) this.agents.selectSession(id);
      this.showTab("agent");
      this.agents.focusApprovals();
    });
    element("audit-current-run").addEventListener("change", () => void this.refreshAudit());
    const runsFilter = element<HTMLInputElement>("runs-filter");
    const runsStatus = element<HTMLSelectElement>("runs-status");
    const filterRuns = () => this.runsPanel.filter(runsFilter.value, runsStatus.value);
    runsFilter.addEventListener("input", filterRuns);
    runsStatus.addEventListener("change", filterRuns);
    element("runs-refresh").addEventListener("click", () => void this.refreshRuns());
    element("extensions-refresh").addEventListener("click", () => void this.refreshExtensions());

    element("btn-apply-json").addEventListener("click", () => {
      try {
        const replaced = this.replaceWorkflow(
          JSON.parse(element<HTMLTextAreaElement>("json-view").value) as Partial<Workflow>,
        );
        if (!replaced) return;
        this.pushLocal(t("status.workflowReplaced"));
      } catch (error) {
        this.pushLocal(t("status.invalidWorkflowJson", { message: (error as Error).message }));
      }
    });

    element("btn-migrate-json").addEventListener("click", () => {
      try {
        const view = element<HTMLTextAreaElement>("json-view");
        const parsed = JSON.parse(view.value) as Partial<Workflow>;
        const migration = migrateLegacyWorkflow(parsed);
        view.value = JSON.stringify(migration.workflow, null, 2);
        if (!this.replaceWorkflow(migration.workflow)) return;
        this.pushLocal(t("status.workflowMigrated", { notes: migration.notes.length }));
        for (const note of migration.notes) this.pushLocal(note);
      } catch (error) {
        this.pushLocal(t("status.invalidWorkflowJson", { message: (error as Error).message }));
      }
    });
    element("btn-runtime-schema").addEventListener("click", () => {
      this.workflow.$schema = this.runtimeSchemaUrl();
      this.workflowChanged();
      this.showTab("json");
      this.pushLocal(t("status.schemaUpdated", { schema: this.workflow.$schema ?? "" }));
    });
  }

  /**
   * The schema URL this deployment serves, which completes exactly the node
   * types the connected runtime installed rather than a static file.
   */
  private bindResizers(): void {
    const app = element("app");
    const left = element("resize-left");
    const right = element("resize-right");
    const drawer = element("resize-drawer");
    let leftWidth = 208;
    let rightWidth = 286;
    let storedDrawerHeight: number | null = null;
    try {
      const stored = localStorage.getItem("nodara.drawer.height");
      if (stored !== null) storedDrawerHeight = Number(stored);
    } catch {
      // Hardened webviews may disable local storage; keep the default.
    }
    const defaultDrawerHeight = Math.round(
      Math.max(180, Math.min(280, window.innerHeight * 0.24)),
    );
    let drawerHeight = storedDrawerHeight !== null && Number.isFinite(storedDrawerHeight)
      ? Math.max(180, Math.min(640, storedDrawerHeight))
      : defaultDrawerHeight;
    app.style.setProperty("--drawer-height", `${drawerHeight}px`);

    installResizer(left, {
      axis: "x",
      value: leftWidth,
      min: 160,
      max: () => Math.max(250, Math.min(430, window.innerWidth - rightWidth - 340)),
      onChange: (value) => {
        leftWidth = value;
        app.style.setProperty("--left-panel", `${value}px`);
      },
    });
    installResizer(right, {
      axis: "x",
      value: rightWidth,
      min: 210,
      max: () => Math.max(210, Math.min(500, window.innerWidth - leftWidth - 340)),
      invert: true,
      onChange: (value) => {
        rightWidth = value;
        app.style.setProperty("--right-panel", `${value}px`);
      },
    });
    installResizer(drawer, {
      axis: "y",
      value: drawerHeight,
      min: 140,
      max: () => Math.max(180, Math.min(640, window.innerHeight - 260)),
      invert: true,
      onChange: (value) => {
        drawerHeight = value;
        app.style.setProperty("--drawer-height", `${value}px`);
        try {
          localStorage.setItem("nodara.drawer.height", String(value));
        } catch {
          // Resizing still works for this session.
        }
      },
    });
  }
  private runtimeSchemaUrl(): string {
    return `${window.location.origin}/api/v1/schema/workflow`;
  }

  private replaceWorkflow(next: Partial<Workflow> | null): boolean {
    const admission = workflowAdmission({ nodes: next?.nodes ?? [] });
    if (!admission.allowed) {
      this.pushLocal(localizeProblem(admission.reason ?? ""));
      return false;
    }
    this.closeSubworkflowPanel();
    applyWorkflow(this.workflow, next);
    pruneWorkflowGroups(this.workflow);
    this.runOverrides.clear();
    this.canvas.select(null);
    this.workflowChanged();
    return true;
  }

  private showTab(name: string): void {
    const feature = this.features.getPanel(name) ?? this.features.getPanel("events");
    if (!feature) return;
    this.activeTab = feature.id;
    if (feature.id !== "agent") this.agents.stopDictation();
    try {
      localStorage.setItem(DRAWER_TAB_KEY, feature.id);
    } catch {
      // Tab persistence is optional.
    }
    for (const tab of document.querySelectorAll<HTMLButtonElement>(".tab")) {
      const active = tab.dataset.tab === feature.id;
      tab.classList.toggle("tab--active", active);
      tab.setAttribute("aria-selected", String(active));
    }
    for (const panel of document.querySelectorAll<HTMLElement>(".drawer__panel")) {
      panel.hidden = panel.id !== feature.panelId;
    }
    if (feature.id === "json") this.renderJson();
    if (feature.id === "runs") void this.refreshRuns();
    if (feature.id === "extensions") void this.refreshExtensions();
    if (feature.id === "audit") void this.refreshAudit();
    if (feature.id === "agent") void this.pollAgentSessions();
  }

  private updateZoomLabel(scale: number): void {
    element("canvas-zoom-level").textContent = `${Math.round(scale * 100)}%`;
  }

  private scheduleHistoryCommit(): void {
    if (this.historyTimer !== null) window.clearTimeout(this.historyTimer);
    this.historyTimer = window.setTimeout(() => {
      this.historyTimer = null;
      this.commitHistory();
    }, 250);
  }

  private flushHistory(): void {
    if (this.historyTimer !== null) {
      window.clearTimeout(this.historyTimer);
      this.historyTimer = null;
    }
    this.commitHistory();
  }

  private commitHistory(): void {
    this.history.push(JSON.stringify(this.workflow));
    this.updateHistoryControls();
  }

  private updateHistoryControls(): void {
    element<HTMLButtonElement>("btn-undo").disabled = !this.history.canUndo();
    element<HTMLButtonElement>("btn-redo").disabled = !this.history.canRedo();
  }

  private undo(): void {
    this.flushHistory();
    const snapshot = this.history.undo();
    if (snapshot !== null) this.restoreHistory(snapshot);
    this.updateHistoryControls();
  }

  private redo(): void {
    this.flushHistory();
    const snapshot = this.history.redo();
    if (snapshot !== null) this.restoreHistory(snapshot);
    this.updateHistoryControls();
  }

  private restoreHistory(snapshot: string): void {
    this.closeSubworkflowPanel();
    applyWorkflow(this.workflow, JSON.parse(snapshot) as Workflow);
    saveDraft(this.workflow);
    this.runOverrides.clear();
    this.diagnostics = [];
    this.workflowRevision += 1;
    this.canvas.select(null);
    this.palette.refreshAvailability();
    this.setValidationState("checking", t("validation.waiting"));
    this.renderWorkspace();
    this.scheduleValidation();
  }

  private runCommand(command: string): void {
    this.commands[command]?.();
  }

  /**
   * A shortcut fires only when its button would be clickable, with one
   * exception: a run parked at a breakpoint is continued by the same key that
   * started it, exactly like Visual Studio's Start/Continue.
   */
  private isCommandEnabled(command: string): boolean {
    if (command === "run" && this.currentRunStatus === "paused") {
      return !this.controls.resumeDisabled;
    }
    const buttonId = buttonIdFor(command);
    const button = buttonId ? document.getElementById(buttonId) : null;
    return button instanceof HTMLButtonElement && !button.disabled;
  }

  /** F5 starts the workflow, or continues one parked at a breakpoint. */
  private runOrContinue(): void {
    if (this.currentRunStatus === "paused") {
      void this.control("resume");
      return;
    }
    void this.run();
  }

  /** Replace the document with an empty workflow, once the user agrees. */
  private newWorkflow(): void {
    if (!confirm(t("dialog.discardWorkflow"))) return;
    this.replaceWorkflow(starterWorkflow());
  }

  private exportWorkflow(): void {
    const blob = new Blob([JSON.stringify(this.workflow, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${this.workflow.id}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  /** Visual Studio's Ctrl+Shift+F5: stop the active run, then start it again. */
  private async restart(): Promise<void> {
    if (this.runStarting || this.controls.restartDisabled) return;
    await this.control("cancel");
    await this.run();
  }

  private renderInspector(): void {
    const edgeId = this.canvas.selectedEdgeId();
    const selected = this.canvas.selectedNodeIds();
    if (!edgeId && selected.length > 1) {
      this.inspector.renderSelection(selected, this.diagnostics);
      return;
    }
    this.inspector.render(this.canvas.selectedNodeId(), this.diagnostics, edgeId);
  }

  /** Render without treating a health poll as a document mutation. */
  private renderWorkspace(): void {
    element("canvas-name").textContent = this.workflow.metadata.name;
    this.canvas.render();
    this.renderJson();
    this.renderProblems();
    this.updateRunControls();
  }

  private activeWorkflow(): Workflow {
    const level = this.subworkflowLevels[this.subworkflowLevels.length - 1];
    return level?.workflow ?? this.workflow;
  }

  /** Open the inline body of a `core.Subworkflow` in the floating panel. */
  private openSubworkflow(nodeId: string, workflow: Workflow = this.workflow): void {
    const node = workflow.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) return;
    const parsed = parseSubworkflow(node);
    if (!parsed) {
      this.pushLocal(t("canvas.subworkflowInvalid"));
      return;
    }
    this.subworkflowLevels = [
      {
        workflow: structuredClone(parsed.workflow),
        title: node.label ?? nodeId,
        nodeId,
      },
    ];
    this.showSubworkflowPanel();
  }

  private openNestedSubworkflow(nodeId: string): void {
    const current = this.activeWorkflow();
    const node = current.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) return;
    const parsed = parseSubworkflow(node);
    if (!parsed) {
      this.pushLocal(t("canvas.subworkflowInvalid"));
      return;
    }
    this.subworkflowLevels.push({
      workflow: structuredClone(parsed.workflow),
      title: node.label ?? nodeId,
      nodeId,
    });
    this.showSubworkflowPanel();
  }

  private resetSubworkflowCanvas(): void {
    const svg = element<SVGSVGElement>("subworkflow-canvas");
    const viewport = svg.querySelector("#subworkflow-viewport");
    if (!viewport) return;
    viewport.replaceChildren();
    const namespace = "http://www.w3.org/2000/svg";
    const edges = document.createElementNS(namespace, "g");
    edges.id = "subworkflow-edges";
    edges.classList.add("edges");
    const nodes = document.createElementNS(namespace, "g");
    nodes.id = "subworkflow-nodes";
    nodes.classList.add("nodes");
    const pending = document.createElementNS(namespace, "path");
    pending.id = "subworkflow-pending-edge";
    pending.classList.add("edge", "edge--pending", "is-hidden");
    viewport.append(edges, nodes, pending);
  }

  private showSubworkflowPanel(): void {
    const level = this.subworkflowLevels[this.subworkflowLevels.length - 1];
    if (!level) return;
    this.subworkflowPanel.hidden = false;
    if (!this.subworkflowPanel.style.left) {
      const left = Math.max(24, window.innerWidth - 984);
      this.subworkflowPanel.style.left = `${left}px`;
      this.subworkflowPanel.style.top = "72px";
    }

    this.subworkflowCanvas?.destroy();
    this.resetSubworkflowCanvas();
    const svg = element<SVGSVGElement>("subworkflow-canvas");
    this.subworkflowCanvas = new Canvas(
      svg,
      level.workflow,
      {
        onChange: () => undefined,
        onSelect: () => undefined,
        onStatus: (message) => this.pushLocal(message),
        descriptorFor: (nodeType) => this.descriptors.get(nodeType),
        onOpenSubworkflow: (id) => this.openNestedSubworkflow(id),
        onActivate: () => {
          if (this.subworkflowCanvas) this.activeCanvas = this.subworkflowCanvas;
        },
      },
      {
        ids: {
          viewport: "subworkflow-viewport",
          nodes: "subworkflow-nodes",
          edges: "subworkflow-edges",
          pendingEdge: "subworkflow-pending-edge",
        },
        readOnly: true,
        markerPrefix: "panel-",
      },
    );
    this.subworkflowCanvas.autoLayout();
    this.subworkflowCanvas.render();
    this.renderSubworkflowBreadcrumb();
    window.requestAnimationFrame(() => this.subworkflowCanvas?.fitToContent());
  }

  private renderSubworkflowBreadcrumb(): void {
    const breadcrumb = element("subworkflow-breadcrumb");
    breadcrumb.replaceChildren();
    const crumb = (label: string, current: boolean, onClick: () => void) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "subworkflow-panel__crumb";
      if (current) button.classList.add("subworkflow-panel__crumb--current");
      button.textContent = label;
      button.disabled = current;
      button.addEventListener("click", onClick);
      breadcrumb.appendChild(button);
    };
    crumb(this.workflow.metadata.name, this.subworkflowLevels.length === 0, () => {
      this.closeSubworkflowPanel();
    });
    this.subworkflowLevels.forEach((level, index) => {
      const separator = document.createElement("span");
      separator.className = "subworkflow-panel__separator";
      separator.textContent = "›";
      breadcrumb.appendChild(separator);
      const current = index === this.subworkflowLevels.length - 1;
      crumb(level.title, current, () => {
        this.subworkflowLevels = this.subworkflowLevels.slice(0, index + 1);
        this.showSubworkflowPanel();
      });
    });
  }

  private closeSubworkflowPanel(): void {
    this.subworkflowPanel.hidden = true;
    this.subworkflowCanvas?.destroy();
    this.subworkflowCanvas = null;
    this.subworkflowLevels = [];
    this.activeCanvas = this.canvas;
    this.renderInspector();
  }

  private bindSubworkflowPanel(): void {
    element("subworkflow-close").addEventListener("click", () => this.closeSubworkflowPanel());
    element("subworkflow-fit").addEventListener("click", () => this.subworkflowCanvas?.fitToContent());
    const header = element("subworkflow-panel-header");
    header.addEventListener("pointerdown", (event) => {
      if ((event.target as Element).closest("button")) return;
      const rect = this.subworkflowPanel.getBoundingClientRect();
      this.subworkflowDrag = {
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top,
      };
      event.preventDefault();
    });
    window.addEventListener("pointermove", (event) => {
      if (!this.subworkflowDrag) return;
      const drag = this.subworkflowDrag;
      const left = Math.max(
        0,
        Math.min(window.innerWidth - 160, drag.left + event.clientX - drag.startX),
      );
      const top = Math.max(
        0,
        Math.min(window.innerHeight - 80, drag.top + event.clientY - drag.startY),
      );
      this.subworkflowPanel.style.left = `${left}px`;
      this.subworkflowPanel.style.top = `${top}px`;
    });
    window.addEventListener("pointerup", () => {
      this.subworkflowDrag = null;
    });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.subworkflowPanel.hidden) {
        this.closeSubworkflowPanel();
      }
    });
  }

  /** Called after every real workflow edit. */
  private workflowChanged(): void {
    this.diagnostics = [];
    saveDraft(this.workflow);
    this.workflowRevision += 1;
    this.palette.refreshAvailability();
    // Preserve the caret while a property field is being edited.
    if (!element("inspector").contains(document.activeElement)) {
      this.renderInspector();
    }
    this.setValidationState("checking", t("validation.waiting"));
    this.renderWorkspace();
    this.scheduleHistoryCommit();
    this.scheduleValidation();
  }

  private renderJson(): void {
    const view = element<HTMLTextAreaElement>("json-view");
    // The periodic health poll also re-renders; while the user is editing the
    // JSON that overwrite would wipe their in-progress edits, so it waits
    // until the textarea loses focus.
    if (document.activeElement !== view) {
      view.value = JSON.stringify(this.workflow, null, 2);
    }
    const hint = element("json-schema");
    const declared = this.workflow.$schema || WORKFLOW_SCHEMA_PATH;
    const origin = declared === WORKFLOW_SCHEMA_PATH ? t("schema.published") : declared;
    hint.textContent = t("schema.hint", {
      origin,
      count: this.descriptors.size || "no",
    });
  }

  private renderProblems(): void {
    const root = element("problems");
    root.replaceChildren();
    const problems: Array<{
      severity: "info" | "warning" | "error";
      text: string;
      nodeId?: string;
      edgeId?: string;
    }> = [
      ...localProblems(this.workflow).map((text) => ({
        severity: "error" as const,
        text: localizeProblem(text),
      })),
      ...this.diagnostics.map(localizeDiagnostic).map((diagnostic) => ({
        severity: diagnostic.severity,
        text: `[${diagnostic.code}] ${diagnostic.message} (${diagnostic.path})${
          diagnostic.hint ? ` — ${diagnostic.hint}` : ""
        }`,
        nodeId: diagnostic.node_id,
        edgeId: diagnostic.edge_id,
      })),
    ];
    const problemsTab = document.querySelector<HTMLButtonElement>('.tab[data-tab="problems"]');
    const problemErrors = problems.filter((problem) => problem.severity === "error").length;
    problemsTab?.classList.toggle("tab--attention", problemErrors > 0);
    this.setTabBadge(
      "problems",
      problems.length > 0 ? String(problems.length) : "",
      problemErrors > 0 ? "error" : "warn",
    );
    if (problems.length === 0) {
      const ok = document.createElement("p");
      ok.className = "muted";
      ok.textContent = t("problems.none");
      root.appendChild(ok);
      return;
    }
    for (const problem of problems) {
      const target = problem.nodeId || problem.edgeId;
      const row = document.createElement(target ? "button" : "p");
      row.className = `problem problem--${problem.severity}`;
      if (row instanceof HTMLButtonElement) {
        row.type = "button";
        row.classList.add("problem--clickable");
        row.title = t("problems.locate");
        row.addEventListener("click", () => {
          this.canvas.focus(problem.nodeId ?? null, problem.edgeId ?? null);
        });
      }
      row.textContent = problem.text;
      root.appendChild(row);
    }
  }

  /** Debounce automatic validation so typing does not send a request per key. */
  private scheduleValidation(delay = 350): void {
    if (this.validationTimer !== null) {
      window.clearTimeout(this.validationTimer);
      this.validationTimer = null;
    }
    if (!this.connected) {
      this.setValidationState(
        "unavailable",
        t("validation.runtimeUnavailable"),
      );
      return;
    }
    this.setValidationState("checking", t("validation.checkingDetail"));
    this.validationTimer = window.setTimeout(() => {
      this.validationTimer = null;
      void this.validate(false);
    }, delay);
  }

  /**
   * Validate the workflow against the live runtime.
   *
   * Automatic passes stay quiet and update the toolbar badge; a manual pass or
   * a pre-run pass can also reveal the Problems tab and log the outcome.
   */
  private async validate(showProblems = false): Promise<boolean> {
    if (this.validationTimer !== null) {
      window.clearTimeout(this.validationTimer);
      this.validationTimer = null;
    }
    if (!this.connected) {
      this.setValidationState("unavailable", t("toolbar.runtimeUnreachable"));
      if (showProblems) this.showTab("problems");
      return false;
    }

    const revision = this.workflowRevision;
    const token = ++this.validateToken;
    this.setValidationState("checking", t("validation.checkingDetail"));
    try {
      const report = await this.client.validate(this.workflow);
      if (token !== this.validateToken || revision !== this.workflowRevision) return false;

      this.diagnostics = report.diagnostics;
      const errors = report.diagnostics.filter((item) => item.severity === "error").length;
      const warnings = report.diagnostics.filter((item) => item.severity === "warning").length;
      this.setValidationState(
        errors > 0 ? "invalid" : "valid",
        errors > 0
          ? `${errors} validation error(s), ${warnings} warning(s).`
          : `${warnings} validation warning(s).`,
        errors,
        warnings,
      );
      // Re-rendering the inspector while a field is focused would discard the
      // caret after the debounce; Problems still receives every diagnostic.
      if (!element("inspector").contains(document.activeElement)) {
        this.renderInspector();
      }
      this.renderProblems();
      if (showProblems) this.showTab("problems");
      if (showProblems) {
        this.pushLocal(
          errors === 0
            ? t("validation.manualValid", { count: report.diagnostics.length })
            : t("validation.manualInvalid", { errors }),
        );
      }
      return errors === 0;
    } catch (error) {
      if (token !== this.validateToken || revision !== this.workflowRevision) return false;
      if (!(error instanceof RuntimeError)) this.connected = false;
      this.diagnostics = [];
      this.setValidationState(
        "unavailable",
        error instanceof RuntimeError ? `${error.code}: ${error.message}` : String(error),
      );
      this.renderProblems();
      if (showProblems) this.reportError(error);
      return false;
    }
  }

  private async run(startPaused = false, stepImmediately = false): Promise<void> {
    if (this.runStarting) return;
    this.runStarting = true;
    this.updateRunControls();
    try {
      const valid = await this.validate(false);
      if (!valid) {
        this.showTab("problems");
        this.pushLocal(t("validation.runBlocked"));
        return;
      }

      this.closeStream?.();
      this.log.clear();
      this.canvas.clearStates();
      this.setStatus("pending");
      const snapshot = await this.client.createRun(
        this.workflow,
        Object.fromEntries(this.runOverrides),
        startPaused,
      );
      this.runId = snapshot.id;
      this.setStatus(snapshot.status);
      this.showTab("events");
      this.pushLocal(t("status.runAccepted", { id: snapshot.id }));

      // The socket close event fires asynchronously; by then this.runId may
      // already point at a newer run, and the old stream must not touch it.
      this.closeStream = this.client.streamRunEvents(snapshot.id, {
        onEvent: (envelope) => {
          if (this.runId !== snapshot.id) return;
          this.log.append(envelope);
          this.applyEvent(envelope.event);
          if (!element("panel-audit").hidden) this.scheduleAuditRefresh();
        },
        onClose: () => {
          if (this.runId === snapshot.id) void this.refreshRun();
          void this.refreshRunsIfVisible();
        },
      });
      if (stepImmediately) {
        const stepped = await this.client.step(snapshot.id);
        this.setStatus(stepped.status);
      }
    } catch (error) {
      this.setStatus(null);
      this.reportError(error);
    } finally {
      this.runStarting = false;
      this.updateRunControls();
    }
  }

  private applyEvent(event: { type: string; code?: string; message?: string }): void {
    switch (event.type) {
      case "run_started":
        this.setStatus("running");
        break;
      case "run_completed":
        this.setStatus("completed");
        break;
      case "run_paused":
        this.setStatus("paused");
        break;
      case "run_resumed":
        this.setStatus("running");
        break;
      case "run_cancelled":
        this.setStatus("cancelled");
        break;
      case "run_failed":
        this.setStatus("failed");
        this.diagnostics = [
          ...this.diagnostics,
          {
            severity: "error",
            code: event.code ?? "E_RUN",
            message: event.message ?? "run failed",
            path: "/runs",
          },
        ];
        this.renderProblems();
        break;
      default:
        break;
    }
  }

  /**
   * Step the active paused run, or start a new paused run and execute its first
   * node when idle. This makes single-step debugging useful even for very short
   * workflows that would otherwise finish before Pause can be clicked.
   */
  private async stepRun(): Promise<void> {
    if (this.stepStarting) return;
    if (
      this.currentRunStatus === "paused" ||
      this.currentRunStatus === "pending" ||
      this.currentRunStatus === "running"
    ) {
      if (this.currentRunStatus === "paused") {
        this.stepStarting = true;
        try {
          await this.control("step");
        } finally {
          this.stepStarting = false;
        }
      }
      return;
    }
    await this.run(true, true);
  }

  private async control(action: "pause" | "resume" | "step" | "cancel"): Promise<void> {
    if (!this.runId) return;
    try {
      const snapshot = await this.client[action](this.runId);
      this.setStatus(snapshot.status);
      void this.refreshRunsIfVisible();
    } catch (error) {
      this.reportError(error);
    }
  }

  /** Poll the runtime for agent sessions while the Agent tab is open. */
  private async pollAgentSessions(): Promise<void> {
    if (this.agentPoll !== null) {
      window.clearTimeout(this.agentPoll);
      this.agentPoll = null;
    }
    try {
      const list = await this.client.agentSessions();
      this.agents.setSessions(list);
      this.lastAgentPollError = null;
      const pending = list.pending_approvals.length;
      this.setTabBadge("agent", pending > 0 ? String(pending) : "", "warn");
      this.pulseAgentTab(AgentPanel.needsAttention(list));
      const gate = list.pending_approvals.find(item => item.approval.run_id === this.runId);
      const review = element<HTMLButtonElement>("audit-approval");
      review.hidden = !gate;
      review.dataset.session = gate?.session_id ?? "";
      review.dataset.approval = gate?.approval.id ?? "";
      review.textContent = gate ? `${t("actions.approve")} · ${gate.approval.node_type}` : "";
    } catch (error) {
      // While the runtime is down this fires every tick; only report the
      // transition into failure, not every repeat of the same error.
      const message = error instanceof RuntimeError ? `${error.code}: ${error.message}` : String(error);
      if (message !== this.lastAgentPollError) {
        this.lastAgentPollError = message;
        this.reportError(error);
      }
    } finally {
      // Keep polling only while the tab is visible; a hidden tab costs nothing.
      const visible = !element("panel-agent").hidden;
      if (visible || ["pending", "running", "paused"].includes(this.currentRunStatus ?? "")) {
        this.agentPoll = window.setTimeout(() => void this.pollAgentSessions(), 1500);
      } else {
        this.agentPoll = null;
        this.lastAgentPollError = null;
      }
    }
  }

  /** Mark the Agent tab when an approval is waiting, so it is not missed. */
  private pulseAgentTab(attention: boolean): void {
    const tab = document.querySelector<HTMLButtonElement>('.tab[data-tab="agent"]');
    if (tab) tab.classList.toggle("tab--attention", attention);
  }

  private async decideApproval(
    sessionId: string,
    approvalId: string,
    approve: boolean,
  ): Promise<void> {
    try {
      await this.client.decideApproval(
        sessionId,
        approvalId,
        approve ? "approved" : "denied",
      );
      if (this.auditApprovalId === approvalId && this.activeTab === "agent") {
        this.auditApprovalId = null;
        this.agents.revealCanvas();
        element("audit-approval").hidden = true;
        this.showTab("audit");
      }
      this.pushLocal(t("status.approval", {
        decision: approve ? t("actions.approve") : t("actions.deny"),
        id: approvalId.slice(0, 8),
        session: sessionId.slice(0, 8),
      }));
      await this.pollAgentSessions();
    } catch (error) {
      this.reportError(error);
    }
  }

  /** Run one streaming Agent turn through the desktop shell. */
  private async submitAgent(
    request: AgentSubmitRequest,
    turnId: string,
    onEvent: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    if (isScreenshotMailGoal(request.goal)) {
      await this.buildScreenshotMail(request, turnId, onEvent);
      return;
    }
    if (!isTauri()) throw new Error(t("agent.desktopOnly"));
    const selected = this.agents.selectedSession();
    if (request.baseMode === "last_plan" && !selected?.plan) {
      throw new Error(t("agent.lastPlanUnavailable"));
    }
    const baseWorkflow = request.baseMode === "last_plan"
      ? selected?.plan?.workflow
      : this.workflow;
    const channel = new Channel<AgentStreamEvent>((event) => onEvent(event));
    const response = await invoke<AgentTurnResponse>("run_agent_turn_stream", {
      turnId,
      onEvent: channel,
      request: {
        runtime_url: defaultRuntimeBaseUrl() || "http://127.0.0.1:8710",
        goal: request.goal,
        constraints: [
          ...(request.extraInstructions.trim() ? [request.extraInstructions.trim()] : []),
          ...(request.promptTemplateInstructions?.trim()
            ? [request.promptTemplateInstructions.trim()]
            : []),
        ],
        base_workflow: baseWorkflow,
        session_id: request.sessionId,
        variables: Object.fromEntries(this.runOverrides),
        mode: request.mode,
        provider: {
          endpoint: request.provider.endpoint,
          model: request.provider.model,
          api_key: request.provider.apiKey || null,
          timeout_ms: request.provider.timeoutMs,
        },
      },
    });
    await this.pollAgentSessions();
    if (response.session_id) {
      this.agents.selectSession(response.session_id);
      if (response.trace) {
        this.agentTraceBySession.set(response.session_id, response.trace);
        this.agents.setSessionTrace(response.session_id, response.trace);
      }
    }
    if (!response.accepted) throw new Error(t("agent.planRejected", { errors: 1 }));
    this.pushLocal(t("status.agentCompleted", { id: response.session_id?.slice(0, 8) ?? "-" }));
    if (response.run?.id) void this.openRun(response.run.id);
  }

  private async stopAgentTurn(turnId: string): Promise<boolean> {
    if (!isTauri()) return false;
    return invoke<boolean>("stop_agent_turn", { turnId });
  }

  private async buildScreenshotMail(request: AgentSubmitRequest, turnId: string, onEvent: (event: AgentStreamEvent) => void): Promise<void> {
    if (!this.connected || !this.descriptors.has("desktop.ScreenshotIndex") || !this.descriptors.has("mail.Digest")) throw new Error(t("recipe.offline"));
    const revision = this.workflowRevision;
    const checkCanvas = () => {
      if (revision !== this.workflowRevision || this.runStarting || ["paused", "running", "pending"].includes(this.currentRunStatus ?? "")) throw new Error(t("recipe.conflict"));
    };
    checkCanvas();
    let workflow = screenshotMailWorkflow();
    let sessionId: string;
    if (isTauri()) {
      // Plan first so Studio can display the validated document before execution starts.
      const response = await invoke<AgentTurnResponse>("run_agent_turn_stream", {
        turnId, onEvent: new Channel<AgentStreamEvent>(onEvent),
        request: { goal: request.goal, recipe: "screenshot_mail", mode: "forbidden", provider: {endpoint: "", model: "recipe"} },
      });
      if (!response.accepted || !response.workflow || !response.session_id) throw new Error(t("agent.planRejected", {errors: 1}));
      workflow = response.workflow;
      sessionId = response.session_id;
    } else {
      // Browser builds can use the fixed local recipe, not a remote model credential.
      onEvent({type: "turn_started"});
      const report = await this.client.validate(workflow);
      const errors = report.diagnostics.filter(d => d.severity === "error");
      const warnings = report.diagnostics.filter(d => d.severity === "warning").length;
      onEvent({type: "validation_result", accepted: !errors.length, errors: errors.length, warnings});
      if (errors.length) throw new Error(errors.map(d => localizeDiagnostic(d).message).join("\n"));
      const session = await this.client.createAgentSession(request.goal, "recipe:screenshot-mail");
      sessionId = session.id;
      await this.client.publishAgentPlan(sessionId, {at_ms: Date.now(), workflow, valid: true, errors: 0, warnings, diagnostics: report.diagnostics});
      await this.client.appendAgentMessage(sessionId, "agent", t("recipe.plan"));
      onEvent({type: "plan_ready", workflow});
    }
    await this.pollAgentSessions();
    this.agents.selectSession(sessionId);
    checkCanvas();
    this.flushHistory();
    if (!this.replaceWorkflow(structuredClone(workflow))) return;
    this.flushHistory();
    this.canvas.fitToContent();
    this.agents.revealCanvas();
    if (request.mode === "forbidden") return;
    this.runStarting = true;
    this.updateRunControls();
    try {
      const run = await this.client.createRun(workflow, {}, request.mode === "manual", {sessionId, approval: request.mode === "all" ? "auto" : "session"});
      await this.openRun(run.id, "audit");
      void this.pollAgentSessions();
    } finally {
      this.runStarting = false;
      this.updateRunControls();
    }
  }

  private async getAgentCredential(profileId: string): Promise<string | null> {
    if (!isTauri()) return null;
    return invoke<string | null>("agent_credential_get", { profileId });
  }

  private async setAgentCredential(profileId: string, secret: string): Promise<void> {
    if (!isTauri()) return;
    await invoke("agent_credential_set", { profileId, secret });
  }

  private async deleteAgentCredential(profileId: string): Promise<void> {
    if (!isTauri()) return;
    await invoke("agent_credential_delete", { profileId });
  }

  /** Run a validated Agent plan without replacing the editor document. */
  private async runAgentPlan(
    workflow: Workflow,
    sessionId: string,
    mode: "forbidden" | "manual" | "partial" | "all",
  ): Promise<void> {
    if (mode === "forbidden") throw new Error(t("agent.runForbidden"));
    const report = await this.client.validate(workflow);
    if (report.diagnostics.some((item) => item.severity === "error")) {
      throw new Error(t("validation.runBlocked"));
    }
    const snapshot = await this.client.createRun(
      workflow,
      Object.fromEntries(this.runOverrides),
      mode === "manual",
      {
        sessionId,
        approval: mode === "all" ? "auto" : "session",
      },
    );
    await this.openRun(snapshot.id);
    this.pushLocal(t("status.runAccepted", { id: snapshot.id }) + " · " + mode);
  }

  /** Resume a run parked by an Agent approval or manual start. */
  private async resumeRun(runId: string): Promise<void> {
    try {
      const snapshot = await this.client.resume(runId);
      this.setStatus(snapshot.status);
      await this.pollAgentSessions();
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }

  /**
   * Capture the screen and bind the run to an Agent session.
   *
   * A continued session receives the previous run's screenshots as native image
   * inputs, so this is how an operator lets the model *look* before it plans a
   * click. The capture is a real node execution, so it goes through the same
   * permission and approval path as any other gated capability: in manual and
   * partial modes the run parks until the operator approves it.
   */
  private async observeScreen(
    sessionId: string,
    mode: "forbidden" | "manual" | "partial" | "all",
  ): Promise<void> {
    if (mode === "forbidden") throw new Error(t("agent.runForbidden"));
    const workflow = emptyWorkflow();
    workflow.id = `workflow.observe-${Date.now().toString(36)}`;
    workflow.metadata.name = t("agent.observeWorkflowName");
    workflow.nodes = [
      { id: "start", type: "core.Start", label: "Start", config: {}, position: { x: 80, y: 160 } },
      {
        id: "capture",
        type: "windows.Desktop.Capture",
        label: t("agent.observeScreen"),
        config: { output_var: "screenshot" },
        position: { x: 400, y: 160 },
      },
      { id: "end", type: "core.End", label: "End", config: { code: 0 }, position: { x: 720, y: 160 } },
    ];
    workflow.edges = [
      { id: "start-capture", kind: "control", source: "start", target: "capture" },
      { id: "capture-end", kind: "control", source: "capture", target: "end" },
    ];
    try {
      const report = await this.client.validate(workflow);
      if (report.diagnostics.some((item) => item.severity === "error")) {
        // The usual cause is a runtime that loaded no plugins, so name it.
        throw new Error(t("agent.observeUnavailable"));
      }
      const snapshot = await this.client.createRun(workflow, {}, mode === "manual", {
        sessionId,
        approval: mode === "all" ? "auto" : "session",
      });
      await this.openRun(snapshot.id);
      this.pushLocal(t("status.observeStarted", { id: snapshot.id.slice(0, 8) }));
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }
  /** Replace the document with the plan the agent proposed. */
  private loadPlan(sessionId: string): void {
    const session = this.agents.selectedSession();
    if (!session || session.id !== sessionId || !session.plan) {
      this.pushLocal(t("status.noPlan"));
      return;
    }
    if (!this.replaceWorkflow(session.plan.workflow)) return;
    this.showTab("json");
    this.pushLocal(t("status.planLoaded", { id: sessionId.slice(0, 8) }));
  }

  /** Follow the run a session started. */
  private async openRun(runId: string, tab: "events" | "audit" = "events"): Promise<void> {
    this.runId = runId;
    this.closeStream?.();
    this.log.clear();
    this.canvas.clearStates();
    if (tab === "audit") element<HTMLInputElement>("audit-current-run").checked = true;
    this.showTab(tab);
    try {
      const snapshot = await this.client.getRun(runId);
      if (this.runId !== runId) return;
      this.setStatus(snapshot.status);
      this.closeStream = this.client.streamRunEvents(runId, {
        onEvent: (envelope) => {
          if (this.runId !== runId) return;
          this.log.append(envelope);
          this.applyEvent(envelope.event);
          if (!element("panel-audit").hidden) this.scheduleAuditRefresh();
        },
        onClose: () => {
          if (this.runId === runId) void this.refreshRun();
          void this.refreshRunsIfVisible();
        },
      });
    } catch (error) {
      this.reportError(error);
    }
  }

  private scheduleAuditRefresh(delay = 180): void {
    if (this.auditRefreshTimer !== null) return;
    this.auditRefreshTimer = window.setTimeout(() => {
      this.auditRefreshTimer = null;
      void this.refreshAudit();
    }, delay);
  }

  /** Load the audit log, optionally narrowed to the run being watched. */
  private async refreshAudit(): Promise<void> {
    const scope = element<HTMLInputElement>("audit-current-run").checked ? this.runId : null;
    const token = ++this.auditToken;
    if (this.auditScope !== scope) {
      this.auditScope = scope;
      this.audit.setData([], null, "audit.loading");
    }
    try {
      const [records, context] = await Promise.all([
        this.client.audit({ runId: scope ?? undefined, limit: 500 }),
        scope ? this.auditContext(scope) : null,
      ]);
      if (token !== this.auditToken) return;
      this.audit.setData(records, context);
    } catch (error) {
      if (token !== this.auditToken) return;
      this.audit.setData([], null, "audit.unavailable");
      this.reportError(error);
    }
  }

  private async auditContext(id: string): Promise<AuditContext | null> {
    try {
      const [run, workflow, events] = await Promise.all([
        this.client.getRun(id), this.client.getRunWorkflow(id), this.client.getRunEvents(id),
      ]);
      return { run, workflow, events };
    } catch {
      // Historical records can outlive the captured workflow and event stream.
      return null;
    }
  }

  /** Load unified built-in, in-process and plugin registration metadata. */
  private async refreshExtensions(): Promise<void> {
    const token = ++this.extensionsToken;
    try {
      const extensions = await this.client.extensions();
      if (token !== this.extensionsToken) return;
      this.extensionsPanel.setExtensions(extensions);
    } catch (error) {
      if (token === this.extensionsToken) this.reportError(error);
    }
  }

  /** Load the runtime's run catalogue for the Runs tab. */
  private async refreshRuns(): Promise<void> {
    const token = ++this.runsToken;
    try {
      const runs = await this.client.listRuns();
      if (token !== this.runsToken) return;
      this.runsPanel.setRuns(runs);
      this.setTabBadge("runs", runs.length > 0 ? String(runs.length) : "");
    } catch (error) {
      if (token === this.runsToken) this.reportError(error);
    }
  }

  private async refreshRunsIfVisible(): Promise<void> {
    if (!element("panel-runs").hidden) await this.refreshRuns();
  }

  private async refreshRun(): Promise<void> {
    const runId = this.runId;
    if (!runId) return;
    try {
      const snapshot = await this.client.getRun(runId);
      if (runId !== this.runId) return;
      this.setStatus(snapshot.status);
      if (snapshot.failure) {
        this.pushLocal(t("status.runFailure", {
          code: snapshot.failure.code,
          message: snapshot.failure.message,
        }));
      }
    } catch {
      // The run may have been discarded; the viewer stays usable either way.
    }
  }

  private setStatus(status: RunStatus | null): void {
    this.currentRunStatus = status;
    this.log.setRunStatus(status);
    this.updateRunControls();
  }

  private setValidationState(
    state: ValidationState,
    detail: string,
    errors = 0,
    warnings = 0,
  ): void {
    this.validationState = state;
    const badge = element<HTMLButtonElement>("validation-status");
    badge.dataset.state = state;
    switch (state) {
      case "checking":
        badge.textContent = t("validation.checking");
        break;
      case "valid":
        badge.textContent = warnings > 0 ? t("validation.validWarnings", { warnings }) : t("validation.valid");
        break;
      case "invalid":
        badge.textContent = warnings > 0 ? t("validation.invalidWarnings", { errors, warnings }) : t("validation.invalid", { errors });
        break;
      case "unavailable":
        badge.textContent = t("validation.unavailable");
        break;
      default:
        badge.textContent = t("validation.notChecked");
        break;
    }
    badge.title = detail;
    this.updateRunControls();
  }

  private updateRunControls(): void {
    const localErrorCount = localProblems(this.workflow).length;
    this.controls = deriveRunControls(
      this.currentRunStatus,
      this.connected,
      this.validationState,
      localErrorCount,
      this.runStarting,
    );
    element<HTMLButtonElement>("btn-run").disabled = this.controls.runDisabled;
    element<HTMLButtonElement>("btn-restart").disabled = this.controls.restartDisabled;
    element<HTMLButtonElement>("btn-run-options").disabled = this.controls.runDisabled;
    element<HTMLButtonElement>("btn-pause").disabled = this.controls.pauseDisabled;
    element<HTMLButtonElement>("btn-resume").disabled = this.controls.resumeDisabled;
    element<HTMLButtonElement>("btn-step").disabled = this.controls.stepDisabled;
    element<HTMLButtonElement>("btn-cancel").disabled = this.controls.cancelDisabled;
    element<HTMLButtonElement>("btn-validate").disabled = !this.connected;
    this.describeRunBlock(this.controls.runBlockReason);
  }

  /**
   * Say why Run is unavailable, in its tooltip.
   *
   * A disabled button receives no clicks, so without this the only trace of a
   * missing plugin node type or an unreachable runtime is the validation badge
   * or the Problems tab. The base title (with its shortcut) is captured once.
   */
  private describeRunBlock(reason: RunBlockReason): void {
    const button = element<HTMLButtonElement>("btn-run");
    const base = button.dataset.baseTitle ?? (button.dataset.baseTitle = button.title);
    const hints: Record<string, string> = {
      offline: t("actions.runOffline"),
      localProblems: t("actions.runLocalProblems"),
      validation: t("actions.runValidationProblems"),
    };
    const hint = reason ? hints[reason] : undefined;
    button.title = hint ? `${base} — ${hint}` : base;
  }

  private reportError(error: unknown): void {
    if (error instanceof RuntimeError) {
      this.pushLocal(`${error.code}: ${error.message}`);
    } else {
      this.pushLocal((error as Error).message ?? String(error));
    }
  }

  private pushLocal(message: string): void {
    const row = document.createElement("div");
    row.className = "event event--local";
    const time = document.createElement("span");
    time.className = "event__time";
    time.textContent = new Date().toLocaleTimeString();
    const kind = document.createElement("span");
    kind.className = "event__kind";
    kind.textContent = t("event.studio");
    const body = document.createElement("span");
    body.className = "event__body";
    body.textContent = message;
    row.append(time, kind, body);
    element("events").appendChild(row);
  }
}

const studio = new Studio();
void studio.start();
