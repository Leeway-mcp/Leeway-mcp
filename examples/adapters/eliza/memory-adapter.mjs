// For this example only: the smallest database adapter an @elizaos/core 2.x AgentRuntime needs for the paths the
// Leeway plugin uses, in memory (a real agent uses a persistence plugin, e.g. @elizaos/plugin-sql). It keeps:
//  - the runtime cache (getCaches / setCaches / deleteCaches), which requireConfirmation and the plugin's parked-spend
//    record use;
//  - one room in one world whose metadata gives the demo user the USER role (the executor resolves the caller's role
//    at the effect boundary);
//  - rows runtime.initialize() writes and reads back (the agent, its entity, rooms, participants): any
//    create<Table>s / upsert<Table>s call keeps its rows by id, get<Table>sByIds reads them.
// Every other adapter method answers "nothing stored" ([] for lists, 0 for counts, true for writes, null otherwise).
export function elizaMemoryAdapter({ world }) {
  const caches = new Map();
  const asked = new Set();
  const tables = new Map(); // table name -> Map(id -> row)
  const participants = new Map(); // room id -> Set(entity id)
  const table = (name) => { if (!tables.has(name)) tables.set(name, new Map()); return tables.get(name); };
  const base = {
    caches, asked, tables,
    getCaches: async (keys) => new Map(keys.filter((k) => caches.has(k)).map((k) => [k, structuredClone(caches.get(k))])),
    setCaches: async (entries) => { for (const e of entries) caches.set(e.key, structuredClone(e.value)); return true; },
    deleteCaches: async (keys) => { for (const k of keys) caches.delete(k); return true; },
    isReady: async () => true, init: async () => {}, initialize: async () => {}, close: async () => {}, runMigrations: async () => {},
    getRoomsByIds: async (ids) => ids.map((id) => table('Rooms').get(id) ?? { id, worldId: world.id, agentId: world.agentId, source: 'test', type: 'DM', name: 'dm' }).map((r) => structuredClone(r)),
    getWorldsByIds: async (ids) => ids.map(() => structuredClone(world)),
    getWorld: async () => structuredClone(world),
    getAgent: async (id) => structuredClone(table('Agents').get(id) ?? null),
    getParticipantsForRooms: async (roomIds) => roomIds.map((roomId) => ({ roomId, entityIds: [...(participants.get(roomId) ?? [])] })),
    createRoomParticipants: async (entityIds, roomId) => { const s = participants.get(roomId) ?? new Set(); for (const e of entityIds) s.add(e); participants.set(roomId, s); return [...entityIds]; },
    transaction: async (fn) => fn(proxy),
  };
  const proxy = new Proxy(base, {
    get(t, p) {
      if (p in t) return t[p];
      if (p === 'then' || typeof p === 'symbol') return undefined;
      asked.add(p);
      const write = /^(create|upsert)([A-Z]\w*?)s$/.exec(p);
      if (write) {
        return async (rows) => {
          const list = Array.isArray(rows) ? rows : [rows];
          for (const r of list) if (r && typeof r === 'object' && r.id) table(`${write[2]}s`).set(r.id, structuredClone(r));
          return p.startsWith('create') ? list.map((r) => r?.id ?? true) : true;
        };
      }
      const read = /^get([A-Z]\w*?s)ByIds$/.exec(p);
      if (read) return async (ids) => (ids ?? []).filter((id) => table(read[1]).has(id)).map((id) => structuredClone(table(read[1]).get(id)));
      if (/^count/.test(p)) return async () => 0;
      if (/^(get|query|search|list)\w*(s|ByIds|For\w*)$/.test(p)) return async () => [];
      if (/^(update|delete|add|remove|set|ensure|patch)/.test(p)) return async () => true;
      return async () => null;
    },
  });
  return proxy;
}
