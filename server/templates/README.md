# Templates for `leeway-mcp new`

Each folder here is a starter project that ships inside the npm package and is copied by `leeway-mcp new <template> [dir]` (server/src/new.js). The list of names is in `TEMPLATES` in new.js: a folder that is not listed there is never copied.

Rules for a template (test/new.js checks them):

- a `package.json` whose `leeway-mcp` dependency is `0.0.0-set-by-leeway-mcp-new`: `new` writes the exact running version instead; every other dependency is pinned to an exact version
- regular files and folders only (no symlinks), no dot-files (npm drops `.gitignore` and `.npmrc` from a package: ship `_gitignore`, renamed on copy)
- no key, token or mainnet setting: testnet only, and a throwaway key made at run time never leaves the run's temp folder
- within the size budget in test/new.js
- exactly the files listed for it in `manifest.json`, with their SHA-256: after changing a template, commit the change and run `node scripts/check-templates.mjs --write` (it lists the files git tracks). `new` refuses to copy a template folder that holds anything else (an untracked `.env`, `node_modules`, a lockfile, a `state/` folder from a demo run), and prepack (`scripts/check-templates.mjs`) refuses to build the package
