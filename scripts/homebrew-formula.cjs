// Use the packaged server's SQLite setup. Keep the tap's embedded config as a
// fallback when replaying releases that predate the npm package.
function updateMigrationRuntime(formula) {
  const config = "scripts/npm/prisma.config.cjs";
  if (formula.includes(config)) return formula;
  return formula.replace(
    /^    \(migrate_dir\/"prisma\.config\.js"\)\.write <<~JS\n[\s\S]*?^    JS$/m,
    (previous) =>
      [
        `    if File.file?("${config}")`,
        `      migrate_dir.install "${config}" => "prisma.config.js"`,
        "    else",
        previous.replace(/^(?=.)/gm, "  "),
        "    end",
        // npm 12 treats the migration prefix as a separate project.
        `    (migrate_dir/"package.json").write '{"private":true,"allowScripts":{"prisma":true,"@prisma/engines":true}}'`,
      ].join("\n"),
  );
}

// The tap uses either a single runtime or a stable dependency alongside a
// separate HEAD runtime. A release must update both the dependency and launcher.
function updateHomebrewFormula(source, { path, stableNode, url, sha256 }) {
  const dependency =
    /^(  depends_on "|  stable do\n    depends_on ")node@\d+"/m;
  const launcher =
    /^(    node = formula_opt_bin\("|    node_formula = build\.head\? \? "node@\d+" : ")node@\d+"/m;
  if (!dependency.test(source) || !launcher.test(source)) {
    throw new Error(
      `${path} is missing a recognized Node.js dependency or launcher`,
    );
  }
  let formula = source
    .replace(dependency, `$1${stableNode}"`)
    .replace(launcher, `$1${stableNode}"`);

  const urlLine = `  url "${url}"`;
  const shaLine = `  sha256 "${sha256}"`;
  if (/^  url ".*"$/m.test(formula)) {
    formula = formula.replace(/^  url ".*"$/m, urlLine);
  } else {
    formula = formula.replace(/^(  homepage ".*"$)/m, `$1\n${urlLine}`);
  }
  if (/^  sha256 ".*"$/m.test(formula)) {
    formula = formula.replace(/^  sha256 ".*"$/m, shaLine);
  } else {
    formula = formula.replace(urlLine, `${urlLine}\n${shaLine}`);
  }
  if (!formula.includes(urlLine) || !formula.includes(shaLine)) {
    throw new Error(`${path} is missing the release archive or checksum`);
  }
  return updateMigrationRuntime(formula);
}

module.exports = { updateHomebrewFormula };
