import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  checkpointRecoveredCompletion,
  executionCompletion,
  recoverExecution,
  UnverifiedProcessGroupError,
  withExecutionJournal,
  type ExecutionCompletion,
} from "./execution-recovery.js";

const { ps } = vi.hoisted(() => ({
  ps: vi.fn<(executable: string, args: string[]) => string>(),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: ps,
}));

const identity = { agentId: "agent", jobId: "build", executionToken: "grant" };
const completion: ExecutionCompletion = {
  status: "SUCCEEDED",
  result: { exitCode: 0, signal: null, cancelled: false, timedOut: false },
};
const group = process.pid + 10_000;
let directory: string;
let journalPath: string;
let marker: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "execution-recovery-diagnostic-"));
  vi.stubEnv("CONTROL_AGENT_CONFIG", join(directory, "config.json"));
  ps.mockReset();
  vi.spyOn(process, "kill").mockReturnValue(true);
  await withExecutionJournal(identity, async (execution) => {
    execution.checkpointCompletion(completion);
  });
  const [file] = await readdir(join(directory, "executions"));
  journalPath = join(directory, "executions", file!);
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  marker = journal.marker;
  await writeFile(
    journalPath,
    JSON.stringify({ ...journal, state: "SETTLING", groups: [group] }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
  "process group diagnostics",
  () => {
    test("identifies unverified members without displaying argv, environment or zombies", async () => {
      const base = (offset: number) =>
        `${group + offset} ${group} S /private/tool --password=secret-argument`;
      const live = [
        base(3),
        base(1),
        base(2),
        `${group + 4} ${group} Z zombie`,
      ];
      let reverse = false;
      ps.mockImplementation((_executable, args) => {
        if (args[0] === "axeww")
          return [
            `${base(1)} SIGNING_PASSWORD=secret-environment`,
            `${base(2)} AIDE_EXECUTION_MARKER=${marker}`,
          ].join("\n");
        if (args[0] === "axww")
          return (reverse ? live.toReversed() : live).join("\n");
        expect(args).toEqual([
          "-p",
          [group + 1, group + 3, group + 2].join(","),
          "-o",
          "pid=,pgid=,comm=",
        ]);
        return [
          `${group + 1} ${group} /private/tool/swiftlint`,
          `${group + 2} ${group} /Applications/Xcode.app/Contents/Build Helper`,
          `${group + 3} ${group + 20} /external/private-path`,
        ].join("\n");
      });
      const diagnostic = `Process group ${group} (leader absent): PID ${group + 1} swiftlint (marker match: no), PID ${group + 3} unknown (marker match: unknown), PID ${group + 2} Build Helper (marker match: yes).`;
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        name: "UnverifiedProcessGroupError",
        group,
        diagnostic,
      });
      reverse = true;
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        diagnostic,
      });
      expect(process.kill).not.toHaveBeenCalled();
    });

    test("caps the process list and keeps the ownership error if names disappear", async () => {
      const rows = Array.from(
        { length: 22 },
        (_, i) => `${group + i + 1} ${group} S /tool`,
      ).join("\n");
      ps.mockImplementation((_executable, args) => {
        if (args[0] !== "-p") return rows;
        throw new Error("ps lookup failed");
      });
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        diagnostic: expect.stringContaining(
          `PID ${group + 20} unknown (marker match: unknown), 2 more omitted.`,
        ),
      });
      expect(process.kill).not.toHaveBeenCalled();
    });

    test("retains the completed build when ownership is lost after SIGTERM", async () => {
      const helper = group + 1;
      let leaderAlive = true;
      ps.mockImplementation((_executable, args) => {
        if (args[0] === "-p") return `${helper} ${group} helper`;
        const rows = [`${helper} ${group} S helper`];
        if (leaderAlive)
          rows.push(`${group} ${group} S aide-execution:${marker}`);
        return rows.join("\n");
      });
      vi.mocked(process.kill).mockImplementation(() => {
        leaderAlive = false;
        return true;
      });
      vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(2_000);

      await expect(recoverExecution(identity)).rejects.toMatchObject({
        name: "UnverifiedProcessGroupError",
        diagnostic: `Process group ${group} (leader absent): PID ${helper} helper (marker match: unknown).`,
      });
      expect(vi.mocked(process.kill).mock.calls).toEqual([[-group, "SIGTERM"]]);
      expect(executionCompletion(identity)).toEqual(completion);
    });

    test("fingerprints all PIDs and their ownership even when diagnostic details fluctuate", async () => {
      const pids = Array.from({ length: 22 }, (_, i) => group + i + 1);
      let detailsAvailable = true;
      let verifiedPid = -1;
      ps.mockImplementation((_executable, args) => {
        if (args[0] === "-p")
          return detailsAvailable ? `${group + 1} ${group} swiftlint` : "";
        return pids
          .map((pid) => {
            const row = `${pid} ${group} S /path/to/helper`;
            if (args[0] !== "axeww") return row;
            if (pid === verifiedPid)
              return `${row} AIDE_EXECUTION_MARKER=${marker}`;
            return detailsAvailable ? `${row} MODE=build` : row;
          })
          .join("\n");
      });
      const initial = await recoverExecution(identity).catch(
        (error: unknown) => error,
      );
      if (!(initial instanceof UnverifiedProcessGroupError))
        throw new Error("Expected an unverified process group");
      expect(initial.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(initial.diagnostic).toContain("swiftlint (marker match: no)");

      detailsAvailable = false;
      pids.reverse();
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        fingerprint: initial.fingerprint,
        diagnostic: expect.stringContaining("unknown (marker match: unknown)"),
      });
      // This PID is beyond the 20 rendered members.
      pids[0] += 1;
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        fingerprint: expect.not.stringMatching(initial.fingerprint),
      });
      pids[0] -= 1;
      verifiedPid = pids[0];
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        fingerprint: expect.not.stringMatching(initial.fingerprint),
      });
    });

    test("skips a reused recorded group and diagnoses an unowned leader in a discovered group", async () => {
      const detached = group + 500;
      const rows = [
        `${group} ${group} S reused`,
        `${detached} ${detached} S leader`,
        `${detached + 1} ${detached} S child`,
      ].join("\n");
      ps.mockImplementation((_executable, args) => {
        if (args[0] === "-p") return `${detached} ${detached} leader`;
        return args[0] === "axeww"
          ? `${rows} AIDE_EXECUTION_MARKER=${marker}`
          : rows;
      });
      await expect(recoverExecution(identity)).rejects.toMatchObject({
        group: detached,
        diagnostic: expect.stringContaining("(leader present)"),
      });
      expect(ps.mock.calls.filter(([, args]) => args[0] === "-p")).toHaveLength(
        1,
      );
      expect(process.kill).not.toHaveBeenCalled();
    });
  },
);

test("persists recovered diagnostics and the uploaded prefix without modifying settlement or recorded groups", async () => {
  const before = JSON.parse(await readFile(journalPath, "utf8"));
  const recovered = {
    ...completion,
    cleanupDiagnostics: [
      { message: "Process group details", createdAt: new Date().toISOString() },
    ],
    uploadedCleanupDiagnostics: 1,
  };
  checkpointRecoveredCompletion(identity, recovered);
  expect(executionCompletion(identity)).toEqual(recovered);
  expect(JSON.parse(await readFile(journalPath, "utf8"))).toEqual({
    ...before,
    completion: recovered,
  });
  await writeFile(
    journalPath,
    JSON.stringify({ ...before, marker: "unexpected" }),
  );
  expect(() => checkpointRecoveredCompletion(identity, recovered)).toThrow(
    "identity is invalid",
  );
});
