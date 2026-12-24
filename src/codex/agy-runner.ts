import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import type {
  CodexHistoryMessage,
  CodexModelOption,
  CodexRunnerInput,
  CodexRuntimeInfo,
  CodexSkillsList
} from "./app-server-runner.js";
import type { CodexRunResult } from "./exec-runner.js";

export type AgyRunnerOptions = {
  agyBin?: string;
  timeoutMs?: number;
  /** Pass --dangerously-skip-permissions so headless agy can run tools without a terminal prompt. */
  skipPermissions?: boolean;
};

const FALLBACK_AGY_PATHS = [
  path.join(os.homedir(), ".local", "bin", "agy"),
  path.join(os.homedir(), "bin", "agy"),
  "/usr/local/bin/agy",
  "/usr/bin/agy"
];

export function resolveAgyCommand(agyBin?: string): string {
  const explicit = agyBin?.trim() || process.env.AGY_BIN?.trim();
  if (explicit) return explicit;
  for (const candidate of FALLBACK_AGY_PATHS) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try the next fallback path
    }
  }
  return "agy";
}

type AgyResult = {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
};

export class AgyRunner {
  private readonly active = new Map<ChildProcess, { aborted: boolean }>();

  constructor(private readonly options: AgyRunnerOptions = {}) {}

  run(input: CodexRunnerInput): Promise<CodexRunResult> {
    const agyCommand = resolveAgyCommand(this.options.agyBin);
    // agy rejects "--model gemini-4-neon-low --effort high" as conflicting: the effort
    // suffix belongs to the model shorthand, so strip it whenever an effort is given.
    const effort = input.effort?.trim() || undefined;
    const model = effort
      ? input.model?.trim().replace(/-(low|medium|high|xhigh|max)$/i, "") || undefined
      : input.model?.trim() || undefined;
    const args = ["-p", input.prompt, "--output-format", "stream-json"];
    if (input.threadId) args.push("--conversation", input.threadId);
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (this.options.skipPermissions) args.push("--dangerously-skip-permissions");

    const cwd = input.cwd && fs.existsSync(input.cwd) ? input.cwd : process.cwd();
    const timeoutMs = this.options.timeoutMs ?? 600_000;

    return new Promise<CodexRunResult>((resolve, reject) => {
      const child = spawn(agyCommand, args, {
        cwd,
        env: { ...process.env, CI: "1", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"]
      });
      const entry = { aborted: false };
      this.active.set(child, entry);

      let text = "";
      let raw = "";
      let stderr = "";
      let conversationId: string | undefined;
      let settled = false;

      const finish = (error?: Error, result?: CodexRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.active.delete(child);
        if (error) reject(error);
        else resolve(result ?? { text, raw });
      };

      const timer = setTimeout(() => {
        entry.aborted = true;
        child.kill("SIGKILL");
        finish(new Error(`agy timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        raw += `${trimmed}\n`;
        let event: any;
        try {
          event = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (event?.event === "init" && typeof event.init?.conversation_id === "string") {
          conversationId = event.init.conversation_id;
          return;
        }
        if (event?.event === "step_update") {
          const step = event.step_update ?? {};
          if (typeof step.conversation_id === "string") conversationId = step.conversation_id;
          const delta = step.text_delta;
          if (typeof delta === "string" && delta.length > 0 && step.step_type === "agent_response") {
            text += delta;
            void input.onDelta?.(delta);
          }
          if (step.step_type === "tool" && typeof step.tool_name === "string") {
            void input.onProgress?.(`agy: ${step.tool_name}`);
          }
          return;
        }
        if (event?.event === "result") {
          const result = event.result as AgyResult | undefined;
          if (!result) return;
          if (typeof result.conversation_id === "string") conversationId = result.conversation_id;
          if (typeof result.response === "string") text = result.response;
          if (result.status && !["SUCCESS", "DONE", "OK"].includes(String(result.status).toUpperCase())) {
            finish(new Error(result.error || `agy ended with status ${result.status}`));
            return;
          }
          finish(undefined, {
            text: text.trim(),
            threadId: conversationId ?? input.threadId,
            raw: raw.trim()
          });
        }
      };

      readline.createInterface({ input: child.stdout }).on("line", handleLine);
      readline.createInterface({ input: child.stderr }).on("line", (line) => {
        stderr += `${line}\n`;
        if (stderr.length > 8_000) stderr = stderr.slice(-8_000);
      });

      child.on("error", (error) => {
        finish(new Error(`无法启动 agy (${agyCommand}): ${error.message}`));
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        if (entry.aborted) return;
        if (code === 0) {
          finish(undefined, {
            text: text.trim(),
            threadId: conversationId ?? input.threadId,
            raw: raw.trim()
          });
          return;
        }
        finish(new Error(
          `agy 退出码 ${code ?? signal ?? "unknown"}${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`
        ));
      });
    });
  }

  runIsolated(input: Omit<CodexRunnerInput, "threadId">): Promise<CodexRunResult> {
    return this.run({ ...input, threadId: undefined });
  }

  stop(): void {
    for (const [child] of this.active) {
      try {
        child.kill("SIGTERM");
      } catch {
        // the process already exited
      }
    }
    this.active.clear();
  }

  async getHistory(): Promise<CodexHistoryMessage[]> {
    return [];
  }

  async getRuntimeInfo(): Promise<CodexRuntimeInfo> {
    return { provider: "agy" };
  }

  async listSkills(): Promise<CodexSkillsList> {
    return { data: [] };
  }

  async setSkillEnabled(): Promise<void> {}

  async listModels(): Promise<CodexModelOption[]> {
    const agyCommand = resolveAgyCommand(this.options.agyBin);
    const output = await new Promise<string>((resolveOutput) => {
      const child = spawn(agyCommand, ["models"], {
        env: { ...process.env, CI: "1", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let out = "";
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        out += `${line}\n`;
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolveOutput(out);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolveOutput("");
      });
    });
    const bases = new Map<string, { displayName: string; efforts: string[] }>();
    for (const rawLine of output.split("\n")) {
      const line = rawLine.trim();
      if (!line || /^Fetching/i.test(line) || /^Error/i.test(line)) continue;
      const [id, ...rest] = line.split("\t");
      const model = id.trim();
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(model)) continue;
      const effort = /-(low|medium|high|xhigh|max)$/i.exec(model)?.[1]?.toLowerCase();
      const base = effort ? model.slice(0, -(effort.length + 1)) : model;
      const displayName = rest.join(" ").trim().replace(/\s*\((low|medium|high|xhigh|max)\)$/i, "").trim() || base;
      const entry = bases.get(base) ?? { displayName, efforts: [] };
      if (effort && !entry.efforts.includes(effort)) entry.efforts.push(effort);
      bases.set(base, entry);
    }
    return [...bases].slice(0, 40).map(([model, info]) => ({
      model,
      displayName: info.displayName,
      description: "Antigravity CLI model",
      isDefault: false,
      defaultEffort: info.efforts[0] ?? "medium",
      supportedEfforts: (info.efforts.length ? info.efforts : ["medium"]).map((value) => ({
        effort: value,
        description: `${value} reasoning effort`
      }))
    }));
  }

  close(): void {
    this.stop();
  }
}
