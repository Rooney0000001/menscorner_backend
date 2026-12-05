const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,x-admin-key',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...CORS },
  });

const TABLES = {
  categories: { cols: ['name', 'slug'], order: 'name ASC' },
  posts: {
    cols: ['title', 'slug', 'excerpt', 'content', 'cover_url', 'category_id', 'published'],
    order: 'p.created_at DESC',
  },
  words: { cols: ['word', 'meaning', 'example', 'date'], order: 'date DESC, id DESC' },
  videos: { cols: ['title', 'url', 'thumbnail_url', 'description'], order: 'created_at DESC' },
  photos: { cols: ['caption', 'url'], order: 'created_at DESC' },
};

const slugify = (s) =>
  String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

const isAdmin = (req, env) =>
  env.ADMIN_KEY && req.headers.get('x-admin-key') === env.ADMIN_KEY;

const POST_SELECT = `
  SELECT p.*, c.name AS category_name, c.slug AS category_slug
  FROM posts p LEFT JOIN categories c ON c.id = p.category_id`;

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

    const url = new URL(req.url);
    const [, api, table, key] = url.pathname.split('/');
    if (api !== 'api') return json({ ok: true, name: "Men's Corner API" });

    try {
      // Admin login check
      if (table === 'login' && req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        const ok = env.ADMIN_KEY && body.key === env.ADMIN_KEY;
        return json({ ok: !!ok }, ok ? 200 : 401);
      }

      // Photo upload from the admin panel (admin only). Images are stored in D1.
      if (table === 'upload' && req.method === 'POST') {
        if (!isAdmin(req, env)) return json({ error: 'Unauthorized' }, 401);
        const { mime, data } = await req.json().catch(() => ({}));
        if (!/^image\/(jpeg|png|webp|gif)$/.test(mime || '') || !data) return json({ error: 'Invalid image' }, 400);
        if (data.length > 1500000) return json({ error: 'Image is too large' }, 413);
        const res = await env.DB.prepare('INSERT INTO images (mime, data) VALUES (?, ?)').bind(mime, data).run();
        const id = res.meta.last_row_id;
        return json({ ok: true, id, url: `${url.origin}/api/img/${id}` }, 201);
      }

      // Serve a stored image to the public site
      if (table === 'img' && req.method === 'GET') {
        const row = await env.DB.prepare('SELECT mime, data FROM images WHERE id = ?').bind(key).first();
        if (!row) return new Response('Not found', { status: 404, headers: CORS });
        const bin = atob(row.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Response(bytes, {
          headers: { 'content-type': row.mime, 'cache-control': 'public, max-age=31536000, immutable', ...CORS },
        });
      }

      const cfg = TABLES[table];
      if (!cfg) return json({ error: 'Not found' }, 404);
      const admin = isAdmin(req, env);

      // ---------- READ (public) ----------
      if (req.method === 'GET') {
        if (table === 'words' && key === 'today') {
          const today = new Date().toISOString().slice(0, 10);
          const row =
            (await env.DB.prepare('SELECT * FROM words WHERE date <= ? ORDER BY date DESC, id DESC LIMIT 1')
              .bind(today).first()) || null;
          return json(row);
        }

        if (table === 'posts') {
          if (key) {
            const row = await env.DB.prepare(
              `${POST_SELECT} WHERE (p.slug = ?1 OR p.id = ?1) ${admin ? '' : 'AND p.published = 1'}`
            ).bind(key).first();
            return row ? json(row) : json({ error: 'Not found' }, 404);
          }
          const cat = url.searchParams.get('category');
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 100);
          const where = [];
          const binds = [];
          if (!(admin && url.searchParams.get('all') === '1')) where.push('p.published = 1');
          if (cat) { where.push('c.slug = ?'); binds.push(cat); }
          const sql = `${POST_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${cfg.order} LIMIT ${limit}`;
          const { results } = await env.DB.prepare(sql).bind(...binds).all();
          return json(results);
        }

        if (key) {
          const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(key).first();
          return row ? json(row) : json({ error: 'Not found' }, 404);
        }
        const { results } = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY ${cfg.order}`).all();
        return json(results);
      }

      // ---------- WRITE (admin only) ----------
      if (!admin) return json({ error: 'Unauthorized' }, 401);

      if (req.method === 'POST') {
        const body = await req.json();
        if (table === 'categories' || table === 'posts') {
          const base = slugify(body.slug || body.name || body.title || '');
          body.slug = table === 'posts' ? `${base}-${Math.random().toString(36).slice(2, 6)}` : base;
        }
        if (table === 'words' && !body.date) body.date = new Date().toISOString().slice(0, 10);
        if (table === 'posts' && body.published === undefined) body.published = 1;

        const cols = cfg.cols.filter((c) => body[c] !== undefined);
        const sql = `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
        const res = await env.DB.prepare(sql).bind(...cols.map((c) => body[c])).run();
        return json({ ok: true, id: res.meta.last_row_id }, 201);
      }

      if (req.method === 'PUT' && key) {
        const body = await req.json();
        const cols = cfg.cols.filter((c) => body[c] !== undefined);
        if (!cols.length) return json({ error: 'Nothing to update' }, 400);
        const sql = `UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(',')} WHERE id = ?`;
        await env.DB.prepare(sql).bind(...cols.map((c) => body[c]), key).run();
        return json({ ok: true });
      }

      if (req.method === 'DELETE' && key) {
        // Remove an uploaded image together with the entry that used it
        const imgCol = { photos: 'url', posts: 'cover_url', videos: 'thumbnail_url' }[table];
        if (imgCol) {
          const row = await env.DB.prepare(`SELECT ${imgCol} AS u FROM ${table} WHERE id = ?`).bind(key).first();
          const m = row && String(row.u || '').match(/\/api\/img\/(\d+)$/);
          if (m) await env.DB.prepare('DELETE FROM images WHERE id = ?').bind(m[1]).run();
        }
        await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(key).run();
        return json({ ok: true });
      }

      return json({ error: 'Method not allowed' }, 405);
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};
