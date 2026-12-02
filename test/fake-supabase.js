// Поддельный Supabase в памяти: только то, что используют бот и API галереи.
// Нужен для тестов и для локальной проверки Mini App без доступа к настоящей базе.
function createFakeSupabase({ rows = [], baseUrl = 'https://x.supabase.co', files = [] } = {}) {
  const db = { updates: rows.map(row => ({ ...row })) };
  const stored = new Map(files.map(path => [path, { contentType: 'image/jpeg', body: Buffer.alloc(0) }]));
  const signedUploads = new Map(); // token -> path
  const nextId = () => Math.max(0, ...db.updates.map(row => Number(row.id) || 0)) + 1;

  const publicUrl = path => `${baseUrl}/storage/v1/object/public/photos/${encodeURIComponent(path)}`;

  function query(table) {
    const state = { action: 'select', filters: [], order: null, limit: null, range: null, mode: 'many' };
    const builder = {
      select: () => builder,
      insert: payloads => Object.assign(state, { action: 'insert', payloads }) && builder,
      delete: () => Object.assign(state, { action: 'delete' }) && builder,
      eq: (column, value) => state.filters.push(row => String(row[column]) === String(value)) && builder,
      in: (column, values) => state.filters.push(row => values.map(String).includes(String(row[column]))) && builder,
      order: (column, { ascending }) => Object.assign(state, { order: [column, ascending] }) && builder,
      limit: n => Object.assign(state, { limit: n }) && builder,
      range: (from, to) => Object.assign(state, { range: [from, to] }) && builder,
      single: () => Object.assign(state, { mode: 'single' }) && builder,
      maybeSingle: () => Object.assign(state, { mode: 'maybe' }) && builder,
      then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
    };

    const matches = row => state.filters.every(filter => filter(row));

    function run() {
      const list = db[table];
      if (state.action === 'insert') {
        // как в настоящей базе: колонки media_type нет
        if (state.payloads.some(p => 'media_type' in p)) {
          return { data: null, error: { message: "column 'media_type' does not exist" } };
        }
        const inserted = state.payloads.map((p, i) => ({ id: nextId() + i, created_at: new Date().toISOString(), ...p }));
        list.push(...inserted);
        return { data: state.mode === 'single' ? inserted[0] : inserted, error: null };
      }
      if (state.action === 'delete') {
        const removed = list.filter(matches);
        db[table] = list.filter(row => !matches(row));
        return { data: removed, error: null };
      }
      let result = list.filter(matches);
      if (state.order) {
        const [column, asc] = state.order;
        result = result.slice().sort((a, b) => (a[column] < b[column] ? -1 : a[column] > b[column] ? 1 : 0) * (asc ? 1 : -1));
      }
      if (state.range) result = result.slice(state.range[0], state.range[1] + 1);
      if (state.limit != null) result = result.slice(0, state.limit);
      if (state.mode === 'maybe') return { data: result[0] ?? null, error: null };
      if (state.mode === 'single') return { data: result[0] ?? null, error: result[0] ? null : { message: 'no rows' } };
      return { data: result, error: null };
    }

    return builder;
  }

  const storage = {
    files: stored,
    removed: [],
    from: () => ({
      upload: async (path, body, { contentType }) => {
        stored.set(path, { contentType, body: Buffer.from(body) });
        return { error: null };
      },
      getPublicUrl: path => ({ data: { publicUrl: publicUrl(path) } }),
      remove: async paths => {
        paths.forEach(path => stored.delete(path));
        storage.removed.push(...paths);
        return { error: null };
      },
      createSignedUploadUrl: async path => {
        const token = `up${Math.random().toString(36).slice(2)}`;
        signedUploads.set(token, path);
        return { data: { path, token, signedUrl: `${baseUrl}/storage/v1/object/upload/sign/photos/${encodeURIComponent(path)}?token=${token}` }, error: null };
      },
      createSignedUrls: async paths => ({
        data: paths.map(path =>
          stored.has(path)
            ? { path, signedUrl: `${baseUrl}/storage/v1/object/sign/photos/${encodeURIComponent(path)}?token=read`, error: null }
            : { path, signedUrl: null, error: 'Object not found' }
        ),
        error: null,
      }),
    }),
  };

  // Имитация HTTP Storage: PUT по подписанной ссылке и GET файлов (для проверки в браузере)
  function handleStorageRequest(req, res) {
    const url = new URL(req.url, 'http://local');
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }

    const upload = url.pathname.match(/^\/storage\/v1\/object\/upload\/sign\/photos\/(.+)$/);
    if (req.method === 'PUT' && upload) {
      const path = decodeURIComponent(upload[1]);
      if (signedUploads.get(url.searchParams.get('token')) !== path) {
        res.writeHead(403, cors);
        return res.end('bad token');
      }
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        stored.set(path, { contentType: req.headers['content-type'], body: Buffer.concat(chunks) });
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Key: `photos/${path}` }));
      });
      return undefined;
    }

    const read = url.pathname.match(/^\/storage\/v1\/object\/(?:sign|public)\/photos\/(.+)$/);
    const file = read && stored.get(decodeURIComponent(read[1]));
    if (req.method === 'GET' && file) {
      res.writeHead(200, { ...cors, 'Content-Type': file.contentType || 'application/octet-stream' });
      return res.end(file.body);
    }

    res.writeHead(404, cors);
    return res.end('not found');
  }

  return { db, storage, from: table => query(table), handleStorageRequest, publicUrl };
}

module.exports = { createFakeSupabase };
