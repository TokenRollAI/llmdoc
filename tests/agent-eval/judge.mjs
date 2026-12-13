// Invoked inside the grading sandbox. Never import code from the candidate.
import { build } from "./workspace.mjs";
import { cases } from "./cases.mjs";
import { grade } from "./grade.mjs";

const task = cases[process.argv[2]];
let result;
try {
  build(process.cwd());
} catch (error) {
  if (!error.message.includes("error TS")) throw error;
  result = { passed: false, failure: "TypeScript build" };
}
console.log(JSON.stringify(result ?? grade(process.cwd(), task)));
