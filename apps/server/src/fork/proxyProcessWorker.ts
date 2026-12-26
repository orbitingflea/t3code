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
  | { readonly _tag: "Ref"; readonly id: number; readonly referenced: boolean }
  | SpawnRequest;

interface SocketWithHandle extends NodeNet.Socket {
  readonly _handle?: {
    setBlocking?(blocking: boolean): number;
  };
}

interface InitMessage {
  readonly socketPath: string;
  readonly token: string;
}

// Effect's proxy client cannot say which commands may outlive the server. A command with this name
// carries that instead: the worker releases the pid in its argument and starts no process.
export const RELEASE_COMMAND = "t3-process-launcher-release";

function runWorker(
  RELEASE_COMMAND: string,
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

  // Each command that dies with the server, by request id, with the process or group that kills it.
  const owned = new Map<
    number,
    { child: NodeChildProcess.ChildProcess; pid: number; target: number; referenced: boolean }
  >();
  let closing = false;
  let disconnected = false;

  const kill = (target: number) => {
    try {
      process.kill(target, "SIGKILL");
    } catch {}
  };

  const releaseById = (id: number, referenced: boolean) => {
    const entry = owned.get(id);
    if (entry === undefined) return;
    entry.referenced = referenced;
    if (referenced) entry.child.ref();
    else entry.child.unref();
  };

  const releaseByPid = (pid: number) => {
    for (const [id, entry] of owned) {
      if (entry.pid === pid) {
        entry.referenced = false;
        entry.child.unref();
        owned.delete(id);
        break;
      }
    }
  };

  const spawn = async (
    socketPath: string,
    token: string,
    { args, command, id, options }: SpawnRequest,
  ) => {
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
      if (disconnected && !closing) return;
      // Commands share file status flags of each socket, and libuv only sets fds 0..2 blocking.
      for (const socket of sockets) {
        const errno = (socket as SocketWithHandle)._handle?.setBlocking?.(true);
        if (errno) throw new Error(`setBlocking failed: ${Util.getSystemErrorName(errno)}`);
      }
      const child = ChildProcess.spawn(command, args, {
        ...options,
        stdio: values as NodeChildProcess.StdioOptions,
      });
      child.on("spawn", () => {
        const pid = child.pid!;
        const target = options.detached ? -pid : pid;
        if (disconnected && !closing) kill(target);
        else owned.set(id, { child, pid, target, referenced: true });
        send({ _tag: "Spawned", id, pid });
      });
      child.on("error", (error) => send({ _tag: "Error", id, error: serializeError(error) }));
      child.on("exit", (code, signal) => {
        owned.delete(id);
        send({ _tag: "Exit", id, code, signal });
      });
    } catch (error) {
      send({ _tag: "Error", id, error: serializeError(error) });
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  };

  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});

  // A server that was killed never stops its commands, so they die with its channel. A deliberate
  // close leaves them, as do released commands.
  process.on("disconnect", () => {
    disconnected = true;
    if (closing) return;
    for (const { target, referenced } of owned.values()) {
      if (referenced) kill(target);
    }
  });

  process.once("message", ({ socketPath, token }: InitMessage) => {
    process.on("message", (request: WorkerRequest) => {
      if (request._tag === "Close") {
        closing = true;
      } else if (request._tag === "Ref") {
        releaseById(request.id, request.referenced);
      } else if (request.command === RELEASE_COMMAND) {
        releaseByPid(Number(request.args[0]));
        send({ _tag: "Error", id: request.id, error: { message: "released", code: "ENOENT" } });
      } else {
        void spawn(socketPath, token, request);
      }
    });
    send({ _tag: "Ready" });
  });
}

export function runProxyProcessWorker(): void {
  runWorker(RELEASE_COMMAND, NodeChildProcess, NodeNet, NodeUtil);
}

export const PROXY_PROCESS_WORKER_ARGS: ReadonlyArray<string> = [
  "--input-type=module",
  "-e",
  `import * as ChildProcess from "node:child_process";\nimport * as Net from "node:net";\nimport * as Util from "node:util";\n(${runWorker.toString()})(${JSON.stringify(RELEASE_COMMAND)}, ChildProcess, Net, Util);`,
];
