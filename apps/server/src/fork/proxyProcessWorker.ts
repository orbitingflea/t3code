// oxlint-disable effecttsgo/node-builtin-import -- Standalone child-process proxy worker runs outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";

interface SpawnRequest {
  readonly _tag?: undefined;
  readonly id: number;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: NodeChildProcess.SpawnOptions & {
    readonly stdio: ReadonlyArray<NodeChildProcess.IOType | number | null | undefined>;
  };
}

type WorkerRequest =
  | { readonly _tag: "Close" }
  | { readonly _tag: "Unref"; readonly id: number }
  | { readonly _tag: "Ref"; readonly id: number }
  | SpawnRequest;

interface CommandEntry {
  readonly child: NodeChildProcess.ChildProcess;
  target: number | undefined;
  referenced: boolean;
}

interface SocketWithHandle extends NodeNet.Socket {
  readonly _handle?: {
    setBlocking?(blocking: boolean): number;
  };
}

interface InitMessage {
  readonly socketPath: string;
  readonly token: string;
}

function runWorker(
  ChildProcess: typeof NodeChildProcess,
  Net: typeof NodeNet,
  Util: typeof NodeUtil,
): void {
  const tokenLength = 16;
  const headerLength = tokenLength + 8;

  if (typeof process.send !== "function") {
    process.stderr.write(
      "The proxy process must be started by NodeChildProcessSpawner.layerProxyProcess\n",
    );
    process.exitCode = 1;
    return;
  }

  const send = (message: unknown) => {
    if (process.connected) process.send?.(message);
  };

  const serializeError = (error: unknown) => {
    const err = error as NodeJS.ErrnoException;
    return {
      message: err.message,
      code: err.code,
      errno: err.errno,
      syscall: err.syscall,
      path: err.path,
    };
  };

  const connect = (socketPath: string, token: string, id: number, fd: number) =>
    new Promise<NodeNet.Socket>((resolve, reject) => {
      const socket = Net.connect(socketPath);
      socket.pause();
      socket.once("error", reject);
      socket.once("connect", () => {
        const header = Buffer.alloc(headerLength);
        header.write(token, "hex");
        header.writeUInt32BE(id, tokenLength);
        header.writeUInt32BE(fd, tokenLength + 4);
        socket.write(header, (error) => (error ? reject(error) : resolve(socket)));
      });
    });

  // Live spawned commands keyed by request id, plus in-flight spawns and early unrefs.
  const commands = new Map<number, CommandEntry>();
  const pending = new Set<number>();
  const unreferenced = new Set<number>();
  let closing = false;
  let disconnected = false;

  const killTarget = (target: number) => {
    try {
      process.kill(target, "SIGKILL");
    } catch {}
  };

  const setReferenced = (id: number, referenced: boolean) => {
    const entry = commands.get(id);
    if (entry === undefined) {
      if (!pending.has(id)) return;
      if (referenced) unreferenced.delete(id);
      else unreferenced.add(id);
      return;
    }
    entry.referenced = referenced;
    if (referenced) entry.child.ref();
    else entry.child.unref();
  };

  const spawn = async (
    socketPath: string,
    token: string,
    { args, command, id, options }: SpawnRequest,
  ) => {
    pending.add(id);
    const stdio = await Promise.allSettled(
      options.stdio.map((mode, fd) =>
        mode === "pipe" ? connect(socketPath, token, id, fd) : mode,
      ),
    );
    const values = stdio.map((result) =>
      result.status === "fulfilled" ? result.value : undefined,
    );
    const sockets = values.filter((value): value is NodeNet.Socket => value instanceof Net.Socket);
    try {
      const failure = stdio.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      const referenced = !unreferenced.delete(id);
      pending.delete(id);
      if (disconnected && !closing && referenced) return;
      // Commands share file status flags of each socket, and libuv only sets fds 0..2 blocking.
      for (const socket of sockets) {
        const errno = (socket as SocketWithHandle)._handle?.setBlocking?.(true);
        if (errno) throw new Error(`setBlocking failed: ${Util.getSystemErrorName(errno)}`);
      }
      const child = ChildProcess.spawn(command, args, {
        ...options,
        stdio: values as NodeChildProcess.StdioOptions,
      });
      const entry: CommandEntry = {
        child,
        target: undefined,
        referenced,
      };
      commands.set(id, entry);
      if (!referenced) child.unref();
      child.on("spawn", () => {
        if (child.pid !== undefined) {
          entry.target = options.detached ? -child.pid : child.pid;
          if (disconnected && !closing && entry.referenced) killTarget(entry.target);
        }
        send({ _tag: "Spawned", id, pid: child.pid });
      });
      child.on("error", (error) => {
        if (entry.target === undefined) commands.delete(id);
        send({ _tag: "Error", id, error: serializeError(error) });
      });
      child.on("exit", (code, signal) => {
        commands.delete(id);
        send({ _tag: "Exit", id, code, signal });
      });
    } catch (error) {
      pending.delete(id);
      unreferenced.delete(id);
      send({ _tag: "Error", id, error: serializeError(error) });
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  };

  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});

  // Unexpected disconnect kills only referenced commands; unreferenced commands and deliberate Close survive.
  process.on("disconnect", () => {
    disconnected = true;
    if (closing) return;
    for (const entry of commands.values()) {
      if (!entry.referenced || entry.target === undefined) continue;
      killTarget(entry.target);
    }
  });

  process.once("message", ({ socketPath, token }: InitMessage) => {
    process.on("message", (request: WorkerRequest) => {
      switch (request._tag) {
        case "Close":
          closing = true;
          return;
        case "Unref":
          setReferenced(request.id, false);
          return;
        case "Ref":
          setReferenced(request.id, true);
          return;
        default:
          void spawn(socketPath, token, request);
      }
    });
    send({ _tag: "Ready", supportsRef: true });
  });
}

export function runProxyProcessWorker(): void {
  runWorker(NodeChildProcess, NodeNet, NodeUtil);
}

export const PROXY_PROCESS_WORKER_ARGS: ReadonlyArray<string> = [
  "--input-type=module",
  "-e",
  `import * as ChildProcess from "node:child_process";\nimport * as Net from "node:net";\nimport * as Util from "node:util";\n(${runWorker.toString()})(ChildProcess, Net, Util);`,
];
