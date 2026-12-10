// Test fixture (node --import): makes stdin, stdout and stderr report a terminal, as a pseudo-terminal does (a few lines of
// Python `pty`, `script`, `expect`, an agent's terminal tool). Leeway's terminal-only prompts accept it. The tests that
// use it show that the terminal check is a usability guard only: the owner passphrase is what protects the owner.
for (const s of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(s, 'isTTY', { value: true, configurable: true });
process.stdin.setRawMode = function setRawMode() { return this; };
