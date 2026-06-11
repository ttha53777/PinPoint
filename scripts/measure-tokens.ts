/**
 * Token-savings sanity check: compares PinPoint tool output size vs the raw
 * file content an agent would Read to answer the same question.
 * Tokens approximated as chars/4.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { Engine } from "../src/engine.js";

const REPO = process.argv[2] ?? "/Users/thalhat/figurints";
const engine = Engine.open(REPO);
engine.refresh();

const tok = (s: string) => Math.round(s.length / 4);
const raw = (...files: string[]) =>
  tok(files.map((f) => readFileSync(path.join(REPO, f), "utf8")).join("\n"));

const cases: { q: string; answer: string; rawFiles: string[] }[] = [
  {
    q: "What's in attendance-service.ts?",
    answer: engine.fileOutline({ path: "lib/services/attendance-service.ts" }),
    rawFiles: ["lib/services/attendance-service.ts"],
  },
  {
    q: "What's in tenant.ts (the org-scoped db wrapper)?",
    answer: engine.fileOutline({ path: "lib/db/tenant.ts" }),
    rawFiles: ["lib/db/tenant.ts"],
  },
  {
    q: "How does the attendance domain fit together?",
    answer: engine.domainOverview({ domain: "attendance" }),
    rawFiles: [
      "app/api/attendance/route.ts",
      "app/api/attendance/[eventId]/route.ts",
      "lib/services/attendance-service.ts",
      "lib/validation/attendance.ts",
      "lib/events/handlers/recalc-attendance.ts",
      "lib/events/actions.ts",
    ],
  },
  {
    q: "What happens when excuse.approved fires?",
    answer: engine.traceEvent({ action: "excuse.approved" }),
    rawFiles: ["lib/services/excuse-service.ts", "lib/events/handlers/recalc-attendance.ts"],
  },
  {
    q: "Who calls recalcBrotherAttendance?",
    answer: engine.whoCalls({ name: "recalcBrotherAttendance" }),
    rawFiles: ["lib/attendance.ts", "lib/events/handlers/recalc-attendance.ts", "prisma/seed.ts"],
  },
  {
    q: "What is recordAttendance and how is it used?",
    answer: engine.getSymbol({ name: "recordAttendance" }),
    rawFiles: ["lib/services/attendance-service.ts", "app/api/attendance/route.ts"],
  },
];

const ratios: number[] = [];
for (const c of cases) {
  const a = tok(c.answer);
  const r = raw(...c.rawFiles);
  const ratio = r / a;
  ratios.push(ratio);
  console.log(
    `${ratio.toFixed(1).padStart(6)}x  pinpoint=${String(a).padStart(5)} raw=${String(r).padStart(6)}  ${c.q}`
  );
}
ratios.sort((x, y) => x - y);
const median = ratios[Math.floor(ratios.length / 2)]!;
console.log(`\nmedian ratio: ${median.toFixed(1)}x  (target >=10x)`);
