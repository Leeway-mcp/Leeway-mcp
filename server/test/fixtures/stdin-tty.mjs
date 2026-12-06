// Test fixture (`node --import`): the CLI reads passphrases from a terminal only (owner.js promptPassphrase). This
// makes a piped stdin and stderr pass for one, so a test can type the passphrase on stdin ("passphrase\n"). Tests only.
process.stdin.isTTY = true;
process.stderr.isTTY = true;
if (typeof process.stdin.setRawMode !== 'function') process.stdin.setRawMode = () => process.stdin;
