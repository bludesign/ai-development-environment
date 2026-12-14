import { readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import {
  git,
  localRemote,
  repository,
  temporaryDirectories,
  registerWorktreeFixtures,
} from "./worktree-fixtures.js";
import {
  branchWorktree,
  commitWorktree,
  discoverWorktrees,
  inspectWorktreeDetail,
  inspectWorktreeDiff,
  inspectWorktreeItem,
  operateWorktree,
} from "./worktrees.js";
import { executeWorktreePreparations } from "./worktree-preparations.js";

registerWorktreeFixtures();

async function renameBranch(
  rootFolder: string,
  folder: string,
  expectedBranch: string,
  branch: string,
) {
  const gitDirectory = await realpath(
    (
      await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
    ).stdout.trim(),
  );
  return branchWorktree(
    {
      action: "RENAME",
      codebaseId: "codebase-1",
      rootFolder,
      folder,
      gitDirectory,
      expectedOrigin: "github.com/openai/codex",
      expectedBranch,
      branch,
      baseBranch: null,
    },
    10_000,
    new AbortController().signal,
    async () => undefined,
  );
}

describe("worktree inventory and inspection", () => {
  test("discovers the primary checkout and linked worktrees", async () => {
    const folder = await repository();
    const remote = await localRemote();
    await git(folder, "remote", "set-url", "origin", remote);
    await git(folder, "push", "-u", "origin", "main");
    const linked = `${folder}-linked tree`;
    temporaryDirectories.push(linked);
    await git(folder, "worktree", "add", "-b", "feature/AIDE-24", linked);
    await writeFile(join(linked, "feature.txt"), "one\ntwo\n");
    await git(linked, "add", "feature.txt");
    await git(linked, "commit", "-m", "Add feature");

    const inventory = await discoverWorktrees(
      folder,
      new Map(),
      null,
      10_000,
      new AbortController().signal,
    );

    expect(inventory).toMatchObject({
      complete: true,
      defaultBranch: "main",
      localBranches: ["feature/AIDE-24", "main"],
      remoteBranches: ["main"],
    });
    expect(inventory.worktrees).toHaveLength(2);
    expect(inventory.worktrees[0]).toMatchObject({
      folder: await realpath(folder),
      relativePath: ".",
      primary: true,
      branch: "main",
      syncState: "IN_SYNC",
    });
    expect(inventory.worktrees[1]).toMatchObject({
      folder: await realpath(linked),
      primary: false,
      branch: "feature/AIDE-24",
      baseAhead: 1,
      baseBehind: 0,
    });
  });

  test.each(["removed", "prunable", "locked"])(
    "rechecks Git when a linked folder disappears during inspection (%s)",
    async (state) => {
      const folder = await realpath(await repository());
      await git(folder, "remote", "set-url", "origin", await localRemote());
      const linked = `${folder}-linked`;
      temporaryDirectories.push(linked);
      await git(folder, "worktree", "add", "-b", "feature/race", linked);

      const inventory = await discoverWorktrees(
        folder,
        new Map(),
        "main",
        10_000,
        new AbortController().signal,
        async (_identity, inspect, path) => {
          if (path === linked) {
            if (state === "removed") {
              await git(folder, "worktree", "remove", linked);
            } else {
              if (state === "locked")
                await git(folder, "worktree", "lock", linked);
              await rm(linked, { recursive: true });
            }
          }
          return inspect();
        },
      );

      expect(inventory.complete).toBe(true);
      expect(inventory.worktrees[0]).toMatchObject({
        folder,
        primary: true,
        availability: "AVAILABLE",
      });
      if (state === "locked") {
        expect(inventory.worktrees[1]).toMatchObject({
          folder: linked,
          availability: "ERROR",
          error: expect.stringContaining("ENOENT"),
        });
      } else {
        expect(inventory.worktrees).toHaveLength(1);
      }
    },
  );

  test("refreshes the remote default branch when origin HEAD changes", async () => {
    const folder = await repository();
    const remote = await localRemote();
    await git(folder, "remote", "set-url", "origin", remote);
    await git(folder, "push", "-u", "origin", "main");
    await git(folder, "checkout", "-b", "release");
    await git(folder, "push", "origin", "release");
    await git(folder, "checkout", "main");
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/release");

    expect(
      (
        await git(folder, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
      ).stdout.trim(),
    ).toBe("origin/main");

    const inventory = await discoverWorktrees(
      folder,
      new Map(),
      "main",
      10_000,
      new AbortController().signal,
    );

    expect(inventory.defaultBranch).toBe("release");
  });

  test("creates a sibling worktree without tracking its base branch", async () => {
    const folder = await repository();
    const target = `${folder}-feature-APP-123`;
    temporaryDirectories.push(target);
    const result = (await branchWorktree(
      {
        codebaseId: "codebase-1",
        rootFolder: folder,
        folder: null,
        gitDirectory: null,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        action: "CREATE",
        mode: "NEW",
        candidates: ["feature/APP-123"],
        stashOnFailure: false,
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    )) as unknown as {
      branch: string;
      worktree: { folder: string; upstream: string | null };
    };

    expect(result.branch).toBe("feature/APP-123");
    expect(result.worktree.folder).toBe(await realpath(target));
    expect(result.worktree.upstream).toBeNull();
    expect((await git(target, "branch", "--show-current")).stdout.trim()).toBe(
      "feature/APP-123",
    );
  });

  test("renames a linked branch in place and preserves its HEAD, edits, and upstream", async () => {
    const folder = await repository();
    const target = `${folder}-rename`;
    temporaryDirectories.push(target);
    await git(folder, "worktree", "add", "-b", "feature/old", target);
    await git(folder, "tag", "feature/old");
    await git(folder, "tag", "feature/new");
    await git(target, "branch", "--set-upstream-to=origin/main");
    await writeFile(join(target, "README.md"), "staged change\n");
    await git(target, "add", "README.md");
    await writeFile(join(target, "README.md"), "unstaged change\n");
    const { stdout: head } = await git(target, "rev-parse", "HEAD");
    const { stdout: status } = await git(target, "status", "--porcelain");
    const before = await inspectWorktreeItem(
      target,
      folder,
      null,
      false,
      10_000,
      new AbortController().signal,
    );
    expect(before.branch).toBe("feature/old");
    const rename = (expectedBranch: string, branch: string) =>
      renameBranch(folder, target, expectedBranch, branch);

    await expect(rename("main", "feature/new")).rejects.toThrow(
      "The worktree branch changed after selection",
    );
    await git(folder, "branch", "taken");
    await expect(rename("feature/old", "taken")).rejects.toThrow(
      "already exists",
    );
    await expect(rename(before.branch!, "feature/new")).resolves.toMatchObject({
      renamedFrom: "feature/old",
      worktree: {
        gitDirectory: before.gitDirectory,
        branch: "feature/new",
        headSha: head.trim(),
        upstream: "origin/main",
        hasStagedChanges: true,
        hasUnstagedChanges: true,
      },
    });
    expect((await git(target, "status", "--porcelain")).stdout).toBe(status);
    expect((await git(folder, "branch", "--list", "feature/old")).stdout).toBe(
      "",
    );
  });

  test("renames a checked-out branch when only its case changes", async () => {
    const folder = await repository();
    await git(folder, "switch", "-c", "Feature/lower");
    await git(folder, "branch", "--set-upstream-to=origin/main");

    await expect(
      renameBranch(folder, folder, "Feature/lower", "feature/LOWER"),
    ).resolves.toMatchObject({
      renamedFrom: "Feature/lower",
      worktree: { branch: "feature/LOWER", upstream: "origin/main" },
    });
    expect(
      (
        await git(
          folder,
          "for-each-ref",
          "--format=%(refname:strip=2)",
          "refs/heads",
        )
      ).stdout
        .trim()
        .split(/\r?\n/),
    ).toEqual(["feature/LOWER", "main"]);
  });

  test("leaves sibling refs untouched when changing a shared namespace's case", async () => {
    const folder = await repository();
    await git(folder, "switch", "-c", "Feature/foo");
    await git(folder, "branch", "Feature/bar");
    const caseInsensitive = await stat(
      join(folder, ".git", "refs", "heads", "feature", "bar"),
    ).then(
      () => true,
      () => false,
    );
    const rename = renameBranch(folder, folder, "Feature/foo", "feature/foo");
    if (caseInsensitive) {
      await expect(rename).rejects.toThrow(
        "could not store the exact branch name",
      );
    } else {
      await expect(rename).resolves.toMatchObject({
        worktree: { branch: "feature/foo" },
      });
    }
    const branches = (
      await git(
        folder,
        "for-each-ref",
        "--format=%(refname:strip=2)",
        "refs/heads",
      )
    ).stdout
      .trim()
      .split(/\r?\n/);
    expect(branches.sort()).toEqual(
      [
        "Feature/bar",
        caseInsensitive ? "Feature/foo" : "feature/foo",
        "main",
      ].sort(),
    );
    expect((await git(folder, "branch", "--show-current")).stdout.trim()).toBe(
      caseInsensitive ? "Feature/foo" : "feature/foo",
    );
  });

  test("keeps both refs when a differently cased destination branch already exists", async () => {
    const folder = await repository();
    await git(folder, "switch", "-c", "feature/lower");
    // Packing the source allows Git to store two distinct refs on APFS too.
    await git(folder, "pack-refs", "--all");
    await git(folder, "branch", "feature/LOWER");
    const list = () =>
      git(folder, "for-each-ref", "--format=%(refname)", "refs/heads");
    const { stdout: before } = await list();

    await expect(
      renameBranch(folder, folder, "feature/lower", "feature/LOWER"),
    ).rejects.toThrow("already exists");
    expect((await list()).stdout).toBe(before);
    expect((await git(folder, "branch", "--show-current")).stdout.trim()).toBe(
      "feature/lower",
    );
  });

  test.each([
    {
      stage: "initial",
      rejection: "update of config-file failed",
      hookCases: `    committed:refs/heads/feature/lower)
      touch .git/config.lock
      ;;
    prepared:refs/heads/aide-rename-*)
      rm -f .git/config.lock
      ;;`,
    },
    {
      stage: "final",
      rejection: "reference-transaction hook",
      hookCases: `    prepared:refs/heads/aide-rename-*)
      if [ ! -e .git/rename-failed ]; then
        touch .git/rename-failed
        exit 1
      fi
      ;;`,
    },
  ])(
    "restores the source branch when Git rejects the $stage case-only rename",
    async ({ rejection, hookCases }) => {
      const folder = await repository();
      await git(folder, "switch", "-c", "feature/lower");
      await git(folder, "branch", "--set-upstream-to=origin/main");
      const hook = join(folder, ".git", "hooks", "reference-transaction");
      await writeFile(
        hook,
        `#!/bin/sh
while read -r old new ref; do
  case "$1:$ref" in
${hookCases}
  esac
done
`,
        { mode: 0o755 },
      );

      await expect(
        renameBranch(folder, folder, "feature/lower", "feature/LOWER"),
      ).rejects.toThrow(rejection);
      expect(
        (await git(folder, "branch", "--show-current")).stdout.trim(),
      ).toBe("feature/lower");
      expect(
        (
          await git(folder, "rev-parse", "--abbrev-ref", "@{upstream}")
        ).stdout.trim(),
      ).toBe("origin/main");
      expect(
        (
          await git(
            folder,
            "for-each-ref",
            "--format=%(refname:strip=2)",
            "refs/heads",
          )
        ).stdout
          .trim()
          .split(/\r?\n/),
      ).toEqual(["feature/lower", "main"]);
    },
  );

  test("stashes and retries a branch switch after Git rejects dirty changes", async () => {
    const folder = await repository();
    await git(folder, "switch", "-c", "release");
    await writeFile(join(folder, "README.md"), "release\n");
    await git(folder, "add", "README.md");
    await git(folder, "commit", "-m", "Release change");
    await git(folder, "switch", "main");
    await writeFile(join(folder, "README.md"), "dirty main\n");
    const gitDirectory = await realpath(
      (
        await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );
    const payload = {
      codebaseId: "codebase-1",
      rootFolder: folder,
      folder,
      gitDirectory,
      expectedOrigin: "github.com/openai/codex",
      baseBranch: "main",
      action: "CHANGE",
      mode: "EXISTING",
      candidates: ["release"],
    };

    await expect(
      branchWorktree(
        { ...payload, stashOnFailure: false },
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow();
    await branchWorktree(
      { ...payload, stashOnFailure: true },
      10_000,
      new AbortController().signal,
      async () => undefined,
    );

    expect((await git(folder, "branch", "--show-current")).stdout.trim()).toBe(
      "release",
    );
    expect((await git(folder, "stash", "list")).stdout).toContain(
      "Automatic stash before switching to release",
    );
  });

  test.each(["main", null])(
    "checks the reviewed source %s after locking the checkout",
    async (expectedBranch) => {
      const folder = await repository();
      const gitDirectory = await realpath(join(folder, ".git"));
      if (expectedBranch === null) await git(folder, "switch", "--detach");
      const payload = {
        codebaseId: "codebase-1",
        rootFolder: folder,
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        expectedBranch,
        baseBranch: "main",
        action: "CHANGE",
        mode: "NEW",
        candidates: ["release"],
        stashOnFailure: false,
      };

      await expect(
        branchWorktree(
          payload,
          10_000,
          new AbortController().signal,
          async () => undefined,
          {
            agentId: "agent-1",
            reportWorktreeActivity: async () => undefined,
            withOperationResources: async (_resources, run) => {
              await git(folder, "switch", "-c", "unreviewed");
              return run();
            },
          },
        ),
      ).rejects.toThrow(
        `Expected ${expectedBranch ?? "detached HEAD"}, found unreviewed.`,
      );
      expect(
        (await git(folder, "branch", "--show-current")).stdout.trim(),
      ).toBe("unreviewed");
      expect((await git(folder, "branch", "--list", "release")).stdout).toBe(
        "",
      );
    },
  );

  test.each(["main", null])(
    "switches when the reviewed source %s matches live HEAD",
    async (expectedBranch) => {
      const folder = await repository();
      const gitDirectory = await realpath(join(folder, ".git"));
      if (expectedBranch === null) await git(folder, "switch", "--detach");
      else await git(folder, "tag", "main");

      await expect(
        branchWorktree(
          {
            codebaseId: "codebase-1",
            rootFolder: folder,
            folder,
            gitDirectory,
            expectedOrigin: "github.com/openai/codex",
            expectedBranch,
            baseBranch: "main",
            action: "CHANGE",
            mode: "NEW",
            candidates: ["release"],
            stashOnFailure: false,
          },
          10_000,
          new AbortController().signal,
          async () => undefined,
        ),
      ).resolves.toMatchObject({ worktree: { branch: "release" } });
    },
  );

  test("suspends and reapplies tracked preparations around a branch change", async () => {
    const folder = await repository();
    await git(folder, "switch", "-c", "release");
    await writeFile(join(folder, "README.md"), "release contents\n");
    await git(folder, "add", "README.md");
    await git(folder, "commit", "-m", "Change release readme");
    await git(folder, "switch", "main");
    const gitDirectory = await realpath(
      (
        await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );
    const preparations = [
      {
        id: "prepared-readme",
        kind: "WRITE" as const,
        path: "README.md",
        contentBase64: Buffer.from("local configuration\n").toString("base64"),
        definitionHash: "prepared-readme-v1",
      },
    ];
    await executeWorktreePreparations(
      folder,
      preparations,
      "APPLY",
      10_000,
      new AbortController().signal,
    );

    await expect(
      branchWorktree(
        {
          codebaseId: "codebase-1",
          rootFolder: folder,
          folder,
          gitDirectory,
          expectedOrigin: "github.com/openai/codex",
          baseBranch: "main",
          action: "CHANGE",
          mode: "EXISTING",
          candidates: ["release"],
          stashOnFailure: false,
          preparations,
        },
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).resolves.toMatchObject({
      branch: "release",
      preparations: [{ id: "prepared-readme", state: "APPLIED" }],
    });
    expect(await readFile(join(folder, "README.md"), "utf8")).toBe(
      "local configuration\n",
    );
    expect((await git(folder, "ls-files", "-v", "README.md")).stdout[0]).toBe(
      "h",
    );
    expect((await git(folder, "status", "--porcelain")).stdout).toBe("");
  });

  test("makes assume-unchanged edits visible to branch-change stashing", async () => {
    const folder = await repository();
    await git(folder, "switch", "-c", "release");
    await writeFile(join(folder, "README.md"), "release contents\n");
    await git(folder, "add", "README.md");
    await git(folder, "commit", "-m", "Change release readme");
    await git(folder, "switch", "main");
    await writeFile(join(folder, "README.md"), "private main contents\n");
    const gitDirectory = await realpath(
      (
        await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );
    const preparations = [
      {
        id: "assume-readme",
        kind: "ASSUME_UNCHANGED" as const,
        path: "README.md",
        contentBase64: null,
        definitionHash: "assume-readme-v1",
      },
    ];
    await executeWorktreePreparations(
      folder,
      preparations,
      "APPLY",
      10_000,
      new AbortController().signal,
    );
    const payload = {
      codebaseId: "codebase-1",
      rootFolder: folder,
      folder,
      gitDirectory,
      expectedOrigin: "github.com/openai/codex",
      baseBranch: "main",
      action: "CHANGE" as const,
      mode: "EXISTING" as const,
      candidates: ["release"],
      preparations,
    };

    await expect(
      branchWorktree(
        { ...payload, stashOnFailure: false },
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).rejects.toThrow();
    expect(await readFile(join(folder, "README.md"), "utf8")).toBe(
      "private main contents\n",
    );
    expect((await git(folder, "ls-files", "-v", "README.md")).stdout[0]).toBe(
      "h",
    );

    await branchWorktree(
      { ...payload, stashOnFailure: true },
      10_000,
      new AbortController().signal,
      async () => undefined,
    );

    expect((await git(folder, "branch", "--show-current")).stdout.trim()).toBe(
      "release",
    );
    expect(await readFile(join(folder, "README.md"), "utf8")).toBe(
      "release contents\n",
    );
    expect((await git(folder, "stash", "list")).stdout).toContain(
      "Automatic stash before switching to release",
    );
    expect((await git(folder, "ls-files", "-v", "README.md")).stdout[0]).toBe(
      "h",
    );
  });

  test("reports base-relative commits and staged, unstaged, and untracked files", async () => {
    const folder = await repository();
    await writeFile(join(folder, "committed.txt"), "committed\n");
    await git(folder, "add", "committed.txt");
    await git(
      folder,
      "commit",
      "-m",
      "Committed change",
      "-m",
      "Keep the complete message.\n12\t34\tnot-a-file-stat",
    );
    await writeFile(join(folder, "staged.txt"), "staged\n");
    await git(folder, "add", "staged.txt");
    await writeFile(join(folder, "README.md"), "base\nunstaged\n");
    await writeFile(join(folder, "untracked.txt"), "first\nsecond\n");

    const detail = await inspectWorktreeDetail(
      folder,
      "main",
      10_000,
      new AbortController().signal,
    );

    expect(detail.commits).toHaveLength(1);
    expect(detail.commits[0]).toMatchObject({
      subject: "Committed change",
      message:
        "Committed change\n\nKeep the complete message.\n12\t34\tnot-a-file-stat",
      additions: 1,
      deletions: 0,
    });
    expect(detail.branchChanges).toContainEqual(
      expect.objectContaining({
        path: "committed.txt",
        changeType: "A",
        additions: 1,
      }),
    );
    expect(detail.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "staged.txt", staged: true }),
        expect.objectContaining({ path: "README.md", unstaged: true }),
        expect.objectContaining({
          path: "untracked.txt",
          untracked: true,
          unstagedAdditions: 2,
        }),
      ]),
    );
  });

  test("associates rename numstat counts with the destination path", async () => {
    const folder = await repository();
    await writeFile(join(folder, "rename-me.txt"), "one\ntwo\nthree\nfour\n");
    await git(folder, "add", "rename-me.txt");
    await git(folder, "commit", "-m", "Add rename source");
    await git(folder, "mv", "rename-me.txt", "renamed.txt");
    await writeFile(
      join(folder, "renamed.txt"),
      "one\ntwo\nthree\nfour\nfive\n",
    );
    await git(folder, "add", "renamed.txt");

    const detail = await inspectWorktreeDetail(
      folder,
      "main",
      10_000,
      new AbortController().signal,
    );

    expect(detail.changes).toContainEqual(
      expect.objectContaining({
        path: "renamed.txt",
        staged: true,
        stagedAdditions: 1,
        stagedDeletions: 0,
      }),
    );
  });

  test("preserves staged rename paths for text and before-side comparisons", async () => {
    const folder = await repository();
    await writeFile(join(folder, "before.png"), "image contents");
    await git(folder, "add", "before.png");
    await git(folder, "commit", "-m", "Add image");
    await git(folder, "mv", "before.png", "after.png");
    await git(folder, "add", "after.png");
    const gitDirectory = await realpath(join(folder, ".git"));

    const result = (await inspectWorktreeDiff(
      {
        codebaseId: "codebase-1",
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        scope: "STAGED",
        path: "after.png",
        previousPath: "before.png",
        commitSha: null,
        uploadId: null,
        side: null,
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    )) as unknown as {
      diff: {
        patch: string;
        beforeAvailable: boolean;
        afterAvailable: boolean;
      };
    };

    expect(result.diff.patch).toContain("rename from before.png");
    expect(result.diff.patch).toContain("rename to after.png");
    expect(result.diff).toMatchObject({
      beforeAvailable: true,
      afterAvailable: true,
    });
  });

  test("does not read oversized untracked files into the diff", async () => {
    const folder = await repository();
    await writeFile(
      join(folder, "large.bin"),
      Buffer.alloc(2 * 1024 * 1024 + 1),
    );
    const gitDirectory = await realpath(join(folder, ".git"));

    const result = (await inspectWorktreeDiff(
      {
        codebaseId: "codebase-1",
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        scope: "UNTRACKED",
        path: "large.bin",
        previousPath: null,
        commitSha: null,
        uploadId: null,
        side: null,
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    )) as unknown as { diff: { patch: string; truncated: boolean } };

    expect(result.diff).toMatchObject({ patch: "", truncated: true });
  });

  test("returns a renderable hunk for an untracked text file", async () => {
    const folder = await repository();
    await writeFile(join(folder, "notes.txt"), "first\nsecond\n");
    const gitDirectory = await realpath(join(folder, ".git"));

    const result = (await inspectWorktreeDiff(
      {
        codebaseId: "codebase-1",
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        scope: "UNTRACKED",
        path: "notes.txt",
        previousPath: null,
        commitSha: null,
        uploadId: null,
        side: null,
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    )) as unknown as { diff: { patch: string; truncated: boolean } };

    expect(result.diff.truncated).toBe(false);
    expect(result.diff.patch).toContain("@@ -0,0 +1,2 @@");
    expect(result.diff.patch).toContain("+first\n+second");
  });

  test("stages changes through the allow-listed operation handler", async () => {
    const folder = await repository();
    await writeFile(join(folder, "new.txt"), "new\n");
    const gitDirectory = await realpath(
      (
        await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );

    const result = await operateWorktree(
      {
        codebaseId: "codebase-1",
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        operation: "STAGE_ALL",
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    );

    expect(result.exitCode).toBe(0);
    expect((await git(folder, "status", "--porcelain")).stdout).toContain(
      "A  new.txt",
    );

    const unstageResult = await operateWorktree(
      {
        codebaseId: "codebase-1",
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        operation: "UNSTAGE_ALL",
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    );

    expect(unstageResult.exitCode).toBe(0);
    expect((await git(folder, "status", "--porcelain")).stdout).toContain(
      "?? new.txt",
    );
  });

  test("clears only the selected worktree's Git index lock", async () => {
    const folder = await repository();
    const linked = `${folder}-linked-lock`;
    temporaryDirectories.push(linked);
    await git(folder, "worktree", "add", "-b", "feature/clear-lock", linked);
    const primaryGitDirectory = await realpath(
      (
        await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );
    const linkedGitDirectory = await realpath(
      (
        await git(linked, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );
    const primaryLock = join(primaryGitDirectory, "index.lock");
    const linkedLock = join(linkedGitDirectory, "index.lock");
    await writeFile(primaryLock, "primary\n");
    await writeFile(linkedLock, "linked\n");

    const result = await operateWorktree(
      {
        codebaseId: "codebase-1",
        folder: linked,
        gitDirectory: linkedGitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        operation: "CLEAR_LOCK",
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    );

    expect(result.exitCode).toBe(0);
    await expect(readFile(linkedLock, "utf8")).rejects.toThrow();
    await expect(readFile(primaryLock, "utf8")).resolves.toBe("primary\n");

    await expect(
      operateWorktree(
        {
          codebaseId: "codebase-1",
          folder: linked,
          gitDirectory: linkedGitDirectory,
          expectedOrigin: "github.com/openai/codex",
          baseBranch: "main",
          operation: "CLEAR_LOCK",
        },
        10_000,
        new AbortController().signal,
        async () => undefined,
      ),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  test("commits exactly the selected paths while preserving other changes", async () => {
    const folder = await repository();
    await writeFile(join(folder, "README.md"), "selected\n");
    await writeFile(join(folder, "other.txt"), "not selected\n");
    await git(folder, "add", "other.txt");
    const gitDirectory = await realpath(
      (
        await git(folder, "rev-parse", "--path-format=absolute", "--git-dir")
      ).stdout.trim(),
    );

    const result = (await commitWorktree(
      {
        codebaseId: "codebase-1",
        folder,
        gitDirectory,
        expectedOrigin: "github.com/openai/codex",
        baseBranch: "main",
        message: "Commit selected file",
        signed: false,
        stageAll: false,
        paths: ["README.md"],
      },
      10_000,
      new AbortController().signal,
      async () => undefined,
    )) as Awaited<ReturnType<typeof commitWorktree>> & {
      commit: { sha: string; subject: string; signed: boolean };
    };

    expect(result.exitCode).toBe(0);
    expect(result.commit).toMatchObject({
      subject: "Commit selected file",
      signed: false,
    });
    expect(
      (
        await git(folder, "show", "--format=", "--name-only", "HEAD")
      ).stdout.trim(),
    ).toBe("README.md");
    expect((await git(folder, "status", "--porcelain")).stdout).toContain(
      "?? other.txt",
    );
  });
});
