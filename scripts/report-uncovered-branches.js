"use strict";

const fs = require("node:fs");

const reportPath = process.argv[2];
if (!reportPath) {
  throw new Error("COVERAGE_REPORT_PATH_REQUIRED");
}

const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
let totalMissed = 0;

for (const [file, coverage] of Object.entries(report)) {
  if (!/(^|\\/)bot\\.js$|(^|\\/)scanner\\.js$/.test(file)) continue;

  const missed = [];
  for (const [branchId, counts] of Object.entries(coverage.b ?? {})) {
    const branch = coverage.branchMap?.[branchId];
    if (!branch || !Array.isArray(counts)) continue;
    counts.forEach((count, arm) => {
      if (count === 0) {
        const location = branch.locations?.[arm] ?? branch.loc;
        const start = location?.start;
        const end = location?.end;
        missed.push({
          line: start?.line ?? branch.loc?.start?.line ?? "?",
          column: start?.column ?? "?",
          endLine: end?.line ?? start?.line ?? "?",
          type: branch.type ?? "branch",
          arm,
        });
      }
    });
  }

  missed.sort((a, b) => (a.line === "?" ? Infinity : a.line) - (b.line === "?" ? Infinity : b.line) || a.column - b.column);
  totalMissed += missed.length;
  process.stdout.write("\\n" + file + ": " + missed.length + " uncovered branch arm(s)\\n");
  for (const item of missed) {
    process.stdout.write("  line " + item.line + ", column " + item.column + " (" + item.type + ", arm " + item.arm + ")\\n");
  }
}

process.stdout.write("\\nTotal uncovered bot/scanner branch arms: " + totalMissed + "\\n");
