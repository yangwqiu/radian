/**
 * E1 + H1/H2/H3: render pi extension_ui_request records.
 * confirm → native card in the chat webview (Allow / Deny / Always allow).
 *   The bridge embeds a `@@meta {json}` first line (tool, toolCallId, bash prefix);
 *   we strip it for display and use it to open the pending diff review (H3) and
 *   to persist always-allow rules (H1).
 * select/input/editor → VSCode quick input (functional fallback).
 * notify/setStatus → VSCode notifications / status bar.
 * Timeout: pi auto-resolves (confirm → false = deny); we mirror expiry in the UI.
 */
import * as vscode from "vscode";
import { ExtensionUiRequest } from "../rpc/types";
import { HostMessage, PermissionConfig, PermissionMode, PermissionRequest } from "../shared/protocol";
import { DiffLike } from "./diff";
import { readConfig, writeConfig } from "./permissionConfig";
import { parseMeta } from "../shared/format";

export interface PermissionDeps {
  post: (m: HostMessage) => void;
  reveal: () => void;
  configFile: string;
  diff?: DiffLike;
  relPath: (absOrRaw: string) => string;
}

export class Permissions {
  private timers = new Map<string, NodeJS.Timeout>();
  // H4: queue — parallel confirms must not drop cards.
  private pending: PermissionRequest[] = [];
  private controllerRef?: { respondUi(id: string, fields: Record<string, unknown>): void };

  constructor(private deps: PermissionDeps) {}

  /** M6: bind to the active controller so answers never cross folders. */
  setController(c?: { respondUi(id: string, fields: Record<string, unknown>): void }): void {
    this.controllerRef = c;
  }

  /** M5: permission rules are per-folder, not per-workspace. */
  setConfigFile(file: string): void {
    this.deps.configFile = file;
  }

  private respond(id: string, fields: Record<string, unknown>): void {
    this.controllerRef?.respondUi(id, fields);
  }

  /** Re-post the outstanding confirm after a webview reload. */
  current(): PermissionRequest | undefined {
    return this.pending[0];
  }

  /** N2: full queue for webview reload replay. */
  all(): readonly PermissionRequest[] {
    return this.pending;
  }

  hasPending(toolCallId: string): boolean {
    return this.pending.some((p) => p.toolCallId === toolCallId);
  }

  /** L11: snapshot arrived late — open the review if its confirm still waits. */
  openReviewIfPending(toolCallId: string): void {
    const req = this.pending.find((p) => p.toolCallId === toolCallId);
    if (req && this.deps.diff?.hasProposed(toolCallId)) void this.deps.diff.openReview(toolCallId);
  }

  /** M6: folder switch invalidates outstanding cards. */
  clearPending(): void {
    for (const p of this.pending) {
      const t = this.timers.get(p.id);
      if (t) clearTimeout(t);
      this.timers.delete(p.id);
      this.deps.post({ type: "permissionResolved", id: p.id, outcome: "expired" });
    }
    this.pending = [];
  }

  config(): PermissionConfig {
    return readConfig(this.deps.configFile);
  }

  postConfig(): void {
    this.deps.post({ type: "permissionConfig", config: this.config() });
  }

  /** H2: mode switch. fullAuto must be confirmed modally by the caller first. */
  applyMode(mode: PermissionMode): void {
    const cfg = this.config();
    cfg.mode = mode;
    writeConfig(this.deps.configFile, cfg);
    this.postConfig();
  }

  handle(req: ExtensionUiRequest): void {
    switch (req.method) {
      case "confirm": {
        const { meta, body } = parseMeta(req.message ?? "");
        const request: PermissionRequest = {
          id: req.id,
          title: req.title ?? "Allow tool call?",
          message: body,
          timeoutMs: req.timeout,
          toolName: meta.tool,
          toolCallId: meta.id,
          bashPrefix: meta.prefix,
        };
        if (meta.id && this.deps.diff?.hasProposed(meta.id)) {
          void this.deps.diff.openReview(meta.id);
          const absPath = this.deps.diff.pathFor(meta.id);
          if (absPath) request.reviewPath = this.deps.relPath(absPath);
        }
        this.pending.push(request);
        this.deps.post({ type: "permissionRequest", request });
        this.deps.reveal();
        // Safety net: a backgrounded window must not leave pi blocked unnoticed.
        if (
          !vscode.window.state.focused &&
          vscode.workspace.getConfiguration("radian").get<boolean>("notifyOnPermission", true)
        ) {
          void vscode.window
            .showWarningMessage(`Pi is waiting for permission: ${request.title}`, "Show panel")
            .then((pick) => {
              if (pick === "Show panel") this.deps.reveal();
            });
        }
        if (req.timeout && req.timeout > 0) {
          const timer = setTimeout(() => {
            this.timers.delete(req.id);
            this.pending = this.pending.filter((p) => p.id !== req.id);
            if (meta.id) void this.deps.diff?.closeReview(meta.id);
            this.deps.post({ type: "permissionResolved", id: req.id, outcome: "expired" });
          }, req.timeout);
          this.timers.set(req.id, timer);
        }
        break;
      }
      case "select": {
        void vscode.window
          .showQuickPick(req.options ?? [], { title: req.title, placeHolder: req.placeholder })
          .then((value) => this.respond(req.id, value !== undefined ? { value } : { cancelled: true }));
        break;
      }
      case "input": {
        void vscode.window
          .showInputBox({ title: req.title, placeHolder: req.placeholder })
          .then((value) => this.respond(req.id, value !== undefined ? { value } : { cancelled: true }));
        break;
      }
      case "editor": {
        void vscode.window
          .showInputBox({ title: req.title, value: req.prefill })
          .then((value) => this.respond(req.id, value !== undefined ? { value } : { cancelled: true }));
        break;
      }
      case "notify": {
        const text = String(req.message ?? (req as { text?: unknown }).text ?? "");
        if (text) void vscode.window.showInformationMessage(`Radian: ${text}`);
        break;
      }
      case "setStatus": {
        const text = String((req as { text?: unknown }).text ?? req.message ?? "");
        if (text) vscode.window.setStatusBarMessage(`Radian: ${text}`, 5000);
        break;
      }
      default:
        // setWidget / setTitle / set_editor_text etc. — ignored in M1
        break;
    }
  }

  /**
   * Answer a confirm. always=true persists an always-allow rule first (H1):
   * bash → command prefix, other tools → tool name. Workspace-level config.
   */
  answer(id: string, allowed: boolean, always = false): void {
    const idx = this.pending.findIndex((p) => p.id === id);
    const request = idx >= 0 ? this.pending[idx] : undefined;
    // N10: stale card (folder switched / already answered) — never respond to an
    // unknown id on the new controller.
    if (!request) {
      this.deps.post({ type: "permissionResolved", id, outcome: "expired" });
      return;
    }
    this.pending.splice(idx, 1);
    if (always && allowed && request) {
      const cfg = this.config();
      if (request.toolName === "bash" && request.bashPrefix) {
        if (!cfg.alwaysPrefixes.includes(request.bashPrefix)) cfg.alwaysPrefixes.push(request.bashPrefix);
      } else if (request.toolName) {
        if (!cfg.alwaysTools.includes(request.toolName)) cfg.alwaysTools.push(request.toolName);
      }
      writeConfig(this.deps.configFile, cfg);
      this.postConfig();
    }
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    if (request?.toolCallId) void this.deps.diff?.closeReview(request.toolCallId);
    this.respond(id, { confirmed: allowed });
    this.deps.post({ type: "permissionResolved", id, outcome: allowed ? "allowed" : "denied" });
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.pending = [];
  }
}