#!/usr/bin/env node
// Runs in a window the bridge opens on Windows: node window.mjs <base64url of {"command", "args"}>
// Windows Terminal puts a command line together anew: it drops quotes and empty arguments, and fills in %VARIABLES%.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const { command, args } = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString('utf8'));
if (command === process.execPath) {
  process.argv = [command, ...args];
  await import(pathToFileURL(args[0]));
} else {
  const child = spawn(command, args, { stdio: 'inherit' });
  process.on('SIGINT', () => {}); // Ctrl+C reaches the program by itself
  child.once('error', (error) => { process.stderr.write(`agent-bridge: could not start ${command} (${error.message})\n`); process.exit(1); });
  child.once('exit', (code) => process.exit(code ?? 1));
}
