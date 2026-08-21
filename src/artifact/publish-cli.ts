// A tiny CLI wrapper around publishTurn, so a real herdr pane (a plain
// shell stand-in for an agent, per S0's scope -- see HerdrRuntime's class
// doc) can trigger the SAME real, atomic, hash-correct publish logic
// production code uses, instead of a hand-rolled shell command
// reimplementing temp-write-then-rename and hashing in bash. This is what
// lets the crash/restart reconciliation tests exercise REAL asynchronous
// timing through a REAL herdr pane (`pane run` submits this command, the
// pane executes it on its own schedule, the orchestrator polls for the
// result exactly like it would for a real agent) rather than a synchronous
// Node-side write that can't represent "prompt sent, turn still in
// progress."
//
// Usage:
//   node publish-cli.js <exchangeDir> <nonceJsonBase64> <contentBase64>
//   node publish-cli.js <exchangeDir> <nonceJsonBase64> --file <path>
//
// The --file form exists for the REAL agent completion contract
// (HerdrRuntime.prompt()'s real-agent branch): a live coding agent
// produces its output by writing a file through its own normal editing
// tools, not by hand-computing a base64 CLI argument through its own
// reasoning -- asking an LLM-driven terminal session to correctly
// base64-encode arbitrary multi-line content as a shell argument is
// fragile in a way "write this file, then run this command" is not. The
// base64-arg form stays for the plain-pane stand-in path (S0-proven,
// PR2's own crash/restart tests), which composes the whole dispatch as
// one self-contained shell command with no separate file-writing step.
import { readFileSync } from 'node:fs';
import { publishTurn } from './publish.js';
import type { Nonce } from '../journal/Journal.js';

const [, , exchangeDir, nonceB64, third, fourth] = process.argv;
if (!exchangeDir || !nonceB64 || !third) {
  console.error('usage: publish-cli.js <exchangeDir> <nonceJsonBase64> <contentBase64 | --file <path>>');
  process.exit(1);
}

const nonce = JSON.parse(Buffer.from(nonceB64, 'base64').toString('utf8')) as Nonce;

let content: string;
if (third === '--file') {
  if (!fourth) {
    console.error('usage: publish-cli.js <exchangeDir> <nonceJsonBase64> --file <path>');
    process.exit(1);
  }
  content = readFileSync(fourth, 'utf8');
} else {
  content = Buffer.from(third, 'base64').toString('utf8');
}

publishTurn(exchangeDir, nonce, content);
