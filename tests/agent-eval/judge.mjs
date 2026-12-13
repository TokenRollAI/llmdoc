// Invoked inside the grading sandbox. Never import code from the candidate.
import { build } from "./workspace.mjs";
import { cases } from "./cases.mjs";
import { unmappedCheck } from "./review.mjs";
import { grade } from "./grade.mjs";

const task = cases[process.argv[2]];
let result;
try {
  build(process.cwd());
} catch (error) {
  if (!error.message.includes("error TS")) throw error;
  result = { passed: false, failure: "TypeScript build" };
}
if (!result) {
  result = grade(process.cwd(), task);
  if (process.argv[3] === "--review") result.unmapped = grade(process.cwd(), unmappedCheck);
}
console.log(JSON.stringify(result));
