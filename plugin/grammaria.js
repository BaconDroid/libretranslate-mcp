import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * Long-lived `grammaria serve` client. Requests are serialized because the
 * protocol pairs one JSON line per request and the checker is single-threaded.
 */
export function createGrammariaClient({ binary, dataDir, timeoutMs = 5000, env = {} }) {
  let child = null;
  let ready = null;
  let rejectReady = null;
  let nextId = 0;
  let running = false;
  let lastStderr = "";
  const pending = new Map();
  const queue = [];

  function rejectAll(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    for (const item of queue.splice(0)) item.reject(error);
  }

  function stop(error) {
    const proc = child;
    child = null;
    ready = null;
    rejectReady?.(error);
    rejectReady = null;
    if (proc) proc.kill();
    rejectAll(error);
  }

  function start() {
    const proc = spawn(binary, ["serve"], {
      env: {
        ...process.env,
        ...(dataDir ? { GRAMMARIA_DATA: dataDir } : {}),
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = proc;
    lastStderr = "";
    proc.stderr.on("data", (chunk) => {
      lastStderr = `${lastStderr}${chunk.toString("utf8")}`.slice(-500);
    });
    proc.stdin.on("error", (error) => {
      if (child === proc) stop(error);
    });
    proc.on("error", (error) => {
      if (child === proc) stop(error);
    });

    let resolved = false;
    ready = new Promise((resolve, reject) => {
      rejectReady = reject;
      const finish = () => {
        if (resolved) return;
        resolved = true;
        rejectReady = null;
        resolve();
      };
      const fail = (error) => {
        if (resolved) return;
        resolved = true;
        rejectReady = null;
        reject(error);
      };
      const rl = createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (message.ready === true) {
          finish();
          return;
        }
        if (typeof message.id !== "number") return;
        const entry = pending.get(message.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(message.id);
        if (Array.isArray(message.matches)) entry.resolve(message.matches);
        else entry.reject(new Error("grammaria returned no matches array"));
      });
      proc.once("exit", (code, signal) => {
        if (child !== proc) return;
        const error = new Error(
          `grammaria exited (${code ?? signal})${lastStderr ? `: ${lastStderr.trim().slice(0, 200)}` : ""}`,
        );
        child = null;
        ready = null;
        fail(error);
        rejectAll(error);
      });
    });
  }

  async function ensureReady() {
    if (!child) start();
    await ready;
  }

  async function send(text, timeoutMsForRequest) {
    await ensureReady();
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const payload = Buffer.from(text, "utf8");
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error(`grammaria timed out after ${timeoutMsForRequest} ms`);
        stop(error);
        reject(error);
      }, Math.max(1, timeoutMsForRequest));
      pending.set(id, { resolve, reject, timer });
      try {
        if (!child) throw new Error("grammaria is not running");
        child.stdin.write(`${id} ${payload.length}\n`);
        child.stdin.write(payload);
        child.stdin.write("\n");
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function drain() {
    if (running) return;
    running = true;
    while (queue.length > 0) {
      const item = queue.shift();
      try {
        item.resolve(await send(item.text, item.timeoutMs));
      } catch (error) {
        item.reject(error);
      }
    }
    running = false;
  }

  return {
    check(text, timeoutMsForRequest = timeoutMs) {
      return new Promise((resolve, reject) => {
        queue.push({ text, timeoutMs: timeoutMsForRequest, resolve, reject });
        drain();
      });
    },
    close() {
      stop(new Error("grammaria client closed"));
    },
  };
}
