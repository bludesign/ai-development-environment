import { expect, test } from "vitest";

import { updateHomebrewFormula } from "./homebrew-formula.cjs";

const release = {
  path: "Formula/control-agent.rb",
  stableNode: "node@26",
  url: "https://example.org/v0.0.172.tar.gz",
  sha256: "a".repeat(64),
};

const current = `  url "https://example.org/v0.0.171.tar.gz"
  sha256 "old"
  depends_on "cloudflared"
  depends_on "node@24"

  def install
    node = formula_opt_bin("node@24")/"node"
  end`;

test("updates the archive, dependency and launcher together for the current tap", () => {
  const result = updateHomebrewFormula(current, release);
  expect(result).toContain(
    `  url "${release.url}"\n  sha256 "${release.sha256}"`,
  );
  expect(result).toContain(
    '  depends_on "cloudflared"\n  depends_on "node@26"',
  );
  expect(result).toContain('    node = formula_opt_bin("node@26")/"node"');
  expect(updateHomebrewFormula(result, release)).toBe(result);
});

test("replaying an older release preserves the separate HEAD runtime", () => {
  const split = `  homepage "https://example.org"
  stable do
    depends_on "node@26"
  end
  head do
    depends_on "node@26"
  end

  def install
    node_formula = build.head? ? "node@26" : "node@26"
    node = formula_opt_bin(node_formula)/"node"
  end`;
  const result = updateHomebrewFormula(split, {
    ...release,
    stableNode: "node@24",
  });
  expect(result).toContain('  stable do\n    depends_on "node@24"');
  expect(result).toContain('  head do\n    depends_on "node@26"');
  expect(result).toContain(
    'node_formula = build.head? ? "node@26" : "node@24"',
  );
});

test("installs the shared SQLite config and permits Prisma's install scripts in the server prefix", () => {
  const server = current.replace(
    "  def install",
    `  def install
    migrate_dir.install "prisma"
    (migrate_dir/"prisma.config.js").write <<~JS
      module.exports = {};
    JS`,
  );
  const result = updateHomebrewFormula(server, release);
  expect(result).toContain(
    'migrate_dir.install "scripts/npm/prisma.config.cjs" => "prisma.config.js"',
  );
  expect(result).toContain("module.exports = {};");
  expect(result).toContain(
    '"allowScripts":{"prisma":true,"@prisma/engines":true}',
  );
  expect(updateHomebrewFormula(result, release)).toBe(result);
});

test.each([
  '  depends_on "node@24"',
  '    node = formula_opt_bin("node@24")/"node"',
])("rejects unrecognized tap layouts missing %s", (line) => {
  expect(() =>
    updateHomebrewFormula(current.replace(line, ""), release),
  ).toThrow(release.path);
});
