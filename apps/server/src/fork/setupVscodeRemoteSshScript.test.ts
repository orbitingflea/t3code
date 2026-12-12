// oxlint-disable effecttsgo/node-builtin-import -- tests execute the standalone bash setup script directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const SCRIPT_PATH = NodePath.resolve(
  import.meta.dirname,
  "../../../../fork/scripts/setup-vscode-remote-ssh.sh",
);

const tempDirs: Array<string> = [];

function makeTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-ssh-setup-"));
  tempDirs.push(dir);
  return dir;
}

function runScript(args: ReadonlyArray<string>) {
  return NodeChildProcess.spawnSync("bash", [SCRIPT_PATH, ...args], {
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("setup-vscode-remote-ssh.sh", () => {
  it("writes an idempotent managed SSH config block with 0600 permissions", () => {
    const dir = makeTempDir();
    const configPath = NodePath.join(dir, "config");
    NodeFS.writeFileSync(configPath, "Host existing-box\n  HostName existing.example.com\n");

    const first = runScript([
      "--alias",
      "my-t3-host",
      "--host",
      "dev.example.com",
      "--user",
      "alice",
      "--port",
      "2222",
      "--identity-file",
      "~/.ssh/id_ed25519",
      "--proxy-jump",
      "bastion.example.com",
      "--ssh-config",
      configPath,
      "--skip-extension",
      "--no-test",
    ]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('Set "SSH host override" to: my-t3-host');

    const afterFirst = NodeFS.readFileSync(configPath, "utf8");
    expect(afterFirst).toContain("Host existing-box");
    expect(afterFirst).toContain("# >>> t3code-remote-ssh my-t3-host >>>");
    expect(afterFirst).toContain("Host my-t3-host");
    expect(afterFirst).toContain("  HostName dev.example.com");
    expect(afterFirst).toContain("  User alice");
    expect(afterFirst).toContain("  Port 2222");
    expect(afterFirst).toContain("  IdentityFile ~/.ssh/id_ed25519");
    expect(afterFirst).toContain("  IdentitiesOnly yes");
    expect(afterFirst).toContain("  ProxyJump bastion.example.com");
    expect(afterFirst).toContain("# <<< t3code-remote-ssh my-t3-host <<<");
    expect(NodeFS.statSync(configPath).mode & 0o777).toBe(0o600);

    // Re-running updates the existing managed block in place without duplicating it.
    const second = runScript([
      "--alias",
      "my-t3-host",
      "--host",
      "new-dev.example.com",
      "--user",
      "bob",
      "--port",
      "22",
      "--ssh-config",
      configPath,
      "--skip-extension",
      "--no-test",
    ]);
    expect(second.status, second.stderr).toBe(0);
    const afterSecond = NodeFS.readFileSync(configPath, "utf8");
    expect(afterSecond.match(/# >>> t3code-remote-ssh my-t3-host >>>/g)).toHaveLength(1);
    expect(afterSecond).toContain("  HostName new-dev.example.com");
    expect(afterSecond).toContain("  User bob");
    expect(afterSecond).not.toContain("Port 22");
    expect(afterSecond).toContain("Host existing-box");

    // Removing deletes only the managed block and keeps unrelated hosts.
    const removed = runScript(["--remove", "my-t3-host", "--ssh-config", configPath]);
    expect(removed.status, removed.stderr).toBe(0);
    const afterRemove = NodeFS.readFileSync(configPath, "utf8");
    expect(afterRemove).not.toContain("Host my-t3-host");
    expect(afterRemove).toContain("Host existing-box");
  });

  it("refuses to duplicate an unmanaged Host alias unless --force is passed", () => {
    const dir = makeTempDir();
    const configPath = NodePath.join(dir, "config");
    NodeFS.writeFileSync(configPath, "Host my-t3-host\n  HostName manual.example.com\n");

    const blocked = runScript([
      "--alias",
      "my-t3-host",
      "--host",
      "dev.example.com",
      "--ssh-config",
      configPath,
      "--skip-extension",
      "--no-test",
    ]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("unmanaged");
  });

  it("rejects --host host:port, out-of-range ports, and invalid characters", () => {
    const badHostFlag = runScript(["--host", "dev.example.com:2222", "--dry-run"]);
    expect(badHostFlag.status).not.toBe(0);
    expect(badHostFlag.stderr).toContain("--port");

    const badPort = runScript(["dev.example.com:99999", "--dry-run"]);
    expect(badPort.status).not.toBe(0);
    expect(badPort.stderr).toContain("65535");

    const badAlias = runScript(["--host", "dev.example.com", "--alias", "-evil", "--dry-run"]);
    expect(badAlias.status).not.toBe(0);
  });

  it("supports positional user@host and user@host:port with --dry-run without creating files", () => {
    const dir = makeTempDir();
    const configPath = NodePath.join(dir, "missing-config");
    const res = runScript(["alice@dev.example.com:2222", "--ssh-config", configPath, "--dry-run"]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Host dev.example.com");
    expect(res.stdout).toContain("  HostName dev.example.com");
    expect(res.stdout).toContain("  User alice");
    expect(res.stdout).toContain("  Port 2222");
    expect(NodeFS.existsSync(configPath)).toBe(false);

    const defaultPort = runScript(["alice@dev.example.com:22", "--dry-run"]);
    expect(defaultPort.status, defaultPort.stderr).toBe(0);
    expect(defaultPort.stdout).not.toContain("Port 22");

    const explicitPortWins = runScript([
      "alice@dev.example.com:2222",
      "--port",
      "2200",
      "--dry-run",
    ]);
    expect(explicitPortWins.status, explicitPortWins.stderr).toBe(0);
    expect(explicitPortWins.stdout).toContain("  Port 2200");
    expect(explicitPortWins.stdout).not.toContain("Port 2222");
  });
});
