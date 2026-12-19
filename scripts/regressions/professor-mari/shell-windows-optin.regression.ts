// Windows has no OS sandbox for Professor Mari's shell, so it stays off there until the owner opts in. Opted in,
// it runs in cmd.exe with nothing of the server's environment but what a shell needs, and the status says so.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getWorkspaceShellSandboxStatus,
  getWorkspaceShellStatus,
  MARI_UNSANDBOXED_SHELL_ENV,
  spawnWorkspaceSandboxedShell,
  unsandboxedWindowsShellAllowed,
} from "../../../packages/server/src/services/professor-mari/workspace-shell-sandbox.js";

delete process.env[MARI_UNSANDBOXED_SHELL_ENV];
assert.equal(unsandboxedWindowsShellAllowed(), false, "off unless the owner turns it on");
process.env[MARI_UNSANDBOXED_SHELL_ENV] = "true";
assert.equal(
  unsandboxedWindowsShellAllowed(),
  process.platform === "win32",
  "the switch means something on Windows only; elsewhere the real sandbox decides",
);

if (process.platform === "win32" && !getWorkspaceShellSandboxStatus().available) {
  assert.deepEqual(getWorkspaceShellStatus(), { available: true, backend: "windows-unsandboxed" });
  const workspace = mkdtempSync(join(tmpdir(), "marinara-mari-win-shell-"));
  try {
    process.env.SECRET_FOR_REGRESSION = "do-not-leak";
    const shell = await spawnWorkspaceSandboxedShell({
      command: "echo hello & echo %SECRET_FOR_REGRESSION% & cd",
      workspaceRoot: workspace,
      env: process.env,
    });
    assert.equal(shell.backend, "windows-unsandboxed");
    let out = "";
    shell.child.stdout?.on("data", (chunk) => (out += String(chunk)));
    await new Promise<void>((resolve) => shell.child.on("close", () => resolve()));
    await shell.cleanup();
    assert.match(out, /hello/);
    assert.ok(!out.includes("do-not-leak"), "the server's own variables do not reach the shell");
    assert.ok(out.toLowerCase().includes(workspace.toLowerCase()), "it starts in the workspace");
  } finally {
    delete process.env.SECRET_FOR_REGRESSION;
    rmSync(workspace, { recursive: true, force: true });
  }
  delete process.env[MARI_UNSANDBOXED_SHELL_ENV];
  assert.equal(getWorkspaceShellStatus().available, false, "and off again when the switch is");
}

console.log("Professor Mari Windows shell opt-in regression passed.");
