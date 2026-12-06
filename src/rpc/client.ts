/**
 * Thin JSONL RPC client for `pi --mode rpc`.
 *
 * Protocol rules (docs/rpc.md, verified against pi 1.5.2):
 * - Strict LF framing; strip optional CR. Never use readline (splits U+2028/2029).
 * - Commands carry an `id`; responses repeat it. Correlate by id, not order.
 * - stdout must be consumed continuously (backpressure stalls pi).
 * - stderr is diagnostics only, never protocol data.
 * - Shutdown: close stdin (EOF) and WAIT. pi exits 0 after orderly shutdown.
 *   Only force-kill after a grace period (killing mid-shutdown crashes libuv on Windows).
 */
import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PiLaunch } from "./locator";
import { ExtensionUiRequest, RpcResponse, RpcState } from "./types";

interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when the exit followed our own stdin-EOF shutdown request. */
  expected: boolean;
}

export class RpcClient extends EventEmitter {
  private child?: ChildProcess;
  private buf = "";
  private nextId = 1;
  private pending = new Map<string, Pending>();
  private writeQueue: string[] = [];
  private draining = false;
  private shutdownRequested = false;
  private exited = false;

  constructor(
    private launch: PiLaunch,
    private cwd: string,
    private args: string[],
    private extraEnv?: Record<string, string>,
  ) {
    super();
  }

  get alive(): boolean {
    return !!this.child && !this.exited;
  }

  /** Spawn and wait until pi answers get_state (readiness probe). Single-use (M7). */
  async start(startupTimeoutMs = 45000): Promise<RpcState> {
    if (this.child) throw new Error("RpcClient is single-use; create a new instance per pi process");
    const child = spawn(this.launch.command, [...this.launch.prefixArgs, ...this.args], {
      cwd: this.cwd,
      shell: this.launch.shell,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.extraEnv },
    });
    this.child = child;

    child.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
    child.stderr!.on("data", (chunk: Buffer) => this.emit("stderr", chunk.toString("utf8")));
    // N16: a pipe dying mid-drain must not strand the write queue forever.
    const pipeDead = (): void => {
      this.writeQueue = [];
      this.draining = false;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("pi stdin pipe closed"));
        this.pending.delete(id);
      }
    };
    child.stdin!.on("error", pipeDead);
    child.stdin!.on("close", pipeDead);
    child.on("error", (err) => {
      this.emit("stderr", `spawn error: ${err.message}\n`);
      this.handleExit(null, null);
    });
    child.on("exit", (code, signal) => this.handleExit(code, signal));

    return (await this.request("get_state", {}, startupTimeoutMs)) as RpcState;
  }

  private onData(chunk: Buffer): void {
    this.buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, "");
      this.buf = this.buf.slice(idx + 1);
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line);
      } catch {
        this.emit("stderr", `unparseable record: ${line.slice(0, 200)}\n`);
        continue;
      }
      this.handleRecord(rec);
    }
  }

  private handleRecord(rec: Record<string, unknown>): void {
    if (rec.type === "response") {
      const resp = rec as unknown as RpcResponse;
      const id = resp.id;
      if (!id) {
        // parse-error responses have no id
        this.emit("stderr", `protocol error: ${resp.error ?? "unknown"}\n`);
        return;
      }
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (resp.success) p.resolve(resp.data);
      else p.reject(new Error(resp.error ?? `${resp.command} failed`));
      return;
    }
    if (rec.type === "extension_ui_request") {
      this.emit("uiRequest", rec as unknown as ExtensionUiRequest);
      return;
    }
    this.emit("event", rec);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    const info: ExitInfo = { code, signal, expected: this.shutdownRequested };
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("pi process exited"));
    }
    this.pending.clear();
    this.emit("exit", info);
  }

  /** Send a command and await its correlated response data. */
  request<T = unknown>(type: string, fields: Record<string, unknown> = {}, timeoutMs = 30000, explicitId?: string): Promise<T> {
    if (!this.alive) return Promise.reject(new Error("pi process is not running"));
    const id = explicitId ?? `req-${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (d: unknown) => void, reject, timer });
      // M8: a dead pipe must fail fast with the real cause, not a 30s "timeout".
      if (!this.write({ id, type, ...fields })) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`${type} failed: pi stdin pipe is closed`));
      }
    });
  }

  /** Answer an extension_ui_request (dialog subprotocol). */
  respondUi(id: string, fields: Record<string, unknown>): void {
    this.write({ type: "extension_ui_response", id, ...fields });
  }

  private write(obj: Record<string, unknown>): boolean {
    const line = JSON.stringify(obj) + "\n";
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return false;
    if (this.draining) {
      this.writeQueue.push(line);
      return true;
    }
    if (!stdin.write(line)) {
      this.draining = true;
      stdin.once("drain", () => this.flushQueue());
    }
    return true;
  }

  private flushQueue(): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) {
      this.writeQueue = [];
      this.draining = false;
      return;
    }
    while (this.writeQueue.length) {
      const line = this.writeQueue.shift()!;
      if (!stdin.write(line)) {
        stdin.once("drain", () => this.flushQueue());
        return;
      }
    }
    this.draining = false;
  }

  /**
   * Orderly shutdown: stdin EOF, wait for exit, force-kill only after grace.
   * Safe to call multiple times.
   */
  async shutdown(graceMs = 10000): Promise<void> {
    const child = this.child;
    if (!child || this.exited) return;
    this.shutdownRequested = true;
    const exitPromise = new Promise<void>((resolve) => this.once("exit", () => resolve()));
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve();
      }, graceMs);
    });
    await Promise.race([exitPromise, timeout]);
    if (timer) clearTimeout(timer);
    // If kill raced an in-progress shutdown, give the exit event a moment.
    if (!this.exited) await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))]);
  }
}