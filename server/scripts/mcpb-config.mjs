// Shared facts about the Claude Desktop bundle (MCP Bundle, .mcpb), used by build-mcpb.mjs, mcpb-button.mjs,
// check-site-claims.mjs and test/install-links.js so the asset name, the download URL and the way Claude Desktop
// fills in the manifest are written down once.
//
// Release assets (attached by the `mcpb` job of .github/workflows/release.yml on a v* tag):
//   leeway-mcp-<version>.mcpb   the versioned file
//   leeway-mcp.mcpb             the same bytes under a stable name, so the site can link
//                               https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb
export const MCPB_ASSET = 'leeway-mcp.mcpb';
export const mcpbVersionedAsset = (version) => `leeway-mcp-${version}.mcpb`;
export const MCPB_URL = `https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/${MCPB_ASSET}`;

// What Claude Desktop runs for a bundle: manifest.server.mcp_config with ${__dirname} replaced by the unpacked
// bundle directory and every ${user_config.<key>} replaced by the user's value or the field's default
// (MANIFEST.md, "Variable substitution"). Booleans and numbers become strings in env, as in Claude Desktop.
// An unknown ${user_config.x} with no value and no default is an error here: the bundle must never ship one.
export function resolveMcpConfig(manifest, dirname, userValues = {}) {
  const fields = manifest.user_config || {};
  const sub = (s) => String(s).replace(/\$\{(__dirname|user_config\.([A-Za-z0-9_]+))\}/g, (_, all, key) => {
    if (all === '__dirname') return dirname;
    if (!Object.hasOwn(fields, key)) throw new Error(`mcp_config references undeclared user_config.${key}`);
    const v = Object.hasOwn(userValues, key) ? userValues[key] : fields[key].default;
    if (v === undefined) throw new Error(`user_config.${key} has no value and no default`);
    return String(v);
  });
  const c = manifest.server.mcp_config;
  return {
    command: sub(c.command),
    args: (c.args || []).map(sub),
    env: Object.fromEntries(Object.entries(c.env || {}).map(([k, v]) => [k, sub(v)])),
  };
}
