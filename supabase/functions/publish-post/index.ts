// Hispo — publication des articles sur GitHub (data/posts.json + img/).
// Secret requis côté Supabase : GITHUB_TOKEN (jeton limité au dépôt, droit Contents en écriture).
// SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont fournis automatiquement par Supabase.

const OWNER = "hispolitique";
const REPO = "hispolitique.github.io";
const BRANCH = "main";
const JSON_PATH = "data/posts.json";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
function secretKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try {
    const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    return k.default || Object.values(k)[0] as string || "";
  } catch { return ""; }
}
const SB_KEY = secretKey();
// Les nouvelles clés (sb_secret_…) passent seulement par l’en-tête apikey.
const SB_HEADERS: Record<string, string> = SB_KEY.startsWith("sb_")
  ? { apikey: SB_KEY }
  : { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };
const GH_TOKEN = Deno.env.get("GITHUB_TOKEN") || "";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const out = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ── Supabase (clé service, côté serveur uniquement) ──
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}${path}`, {
    ...init,
    headers: { ...SB_HEADERS, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error(`Supabase ${r.status} : ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function checkAdmin(req: Request) {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new Error("Connexion requise.");
  const u = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${jwt}` } });
  if (!u.ok) throw new Error("Session expirée, reconnecte-toi.");
  const user = await u.json();
  const p = await sb(`/rest/v1/profiles?id=eq.${user.id}&select=role,status`);
  if (!p?.[0] || p[0].role !== "admin" || p[0].status !== "active") throw new Error("Réservé aux admins.");
  return user;
}

// ── GitHub ──
async function gh(path: string, init: RequestInit = {}, raw = false) {
  const r = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "hispo-publish",
      ...(init.headers || {}),
    },
  });
  return r;
}
async function ghJson(path: string, init: RequestInit = {}) {
  const r = await gh(path, init);
  if (!r.ok) throw new Error(`GitHub ${r.status} : ${await r.text()}`);
  return r.json();
}

async function readPosts(): Promise<any[]> {
  const r = await gh(`/contents/${JSON_PATH}?ref=${BRANCH}`, {}, true);
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`GitHub ${r.status} : ${await r.text()}`);
  return JSON.parse(await r.text());
}

// Un seul commit pour le JSON et les images : un seul redéploiement du site.
async function commit(files: { path: string; content: string; encoding: "utf-8" | "base64" }[], message: string) {
  for (let essai = 0; essai < 3; essai++) {
    const ref = await ghJson(`/git/ref/heads/${BRANCH}`);
    const head = ref.object.sha;
    const c = await ghJson(`/git/commits/${head}`);
    const tree = [];
    for (const f of files) {
      const b = await ghJson(`/git/blobs`, { method: "POST", body: JSON.stringify({ content: f.content, encoding: f.encoding }) });
      tree.push({ path: f.path, mode: "100644", type: "blob", sha: b.sha });
    }
    const t = await ghJson(`/git/trees`, { method: "POST", body: JSON.stringify({ base_tree: c.tree.sha, tree }) });
    const nc = await ghJson(`/git/commits`, { method: "POST", body: JSON.stringify({ message, tree: t.sha, parents: [head] }) });
    const up = await gh(`/git/refs/heads/${BRANCH}`, { method: "PATCH", body: JSON.stringify({ sha: nc.sha }) });
    if (up.ok) return nc.sha;
    if (up.status !== 422) throw new Error(`GitHub ${up.status} : ${await up.text()}`);
  }
  throw new Error("GitHub occupé, réessaie dans un instant.");
}

// ── Images : data:… ou Supabase Storage → fichier dans img/ ──
const b64 = (u8: Uint8Array) => {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
};
async function hash12(u8: Uint8Array) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", u8));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 12);
}
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

async function toRepoImage(url: string, files: Map<string, any>): Promise<string> {
  if (!url) return url;
  let content = "", mime = "image/jpeg";
  const m = url.match(/^data:(image\/[a-z]+);base64,(.+)$/s);
  if (m) {
    mime = m[1];
    content = m[2]; // déjà en base64 : pas besoin de décoder
  } else if (url.startsWith(SB_URL) && url.includes("/storage/v1/object/")) {
    const r = await fetch(url);
    if (!r.ok) return url;
    mime = (r.headers.get("content-type") || mime).split(";")[0];
    content = b64(new Uint8Array(await r.arrayBuffer()));
  }
  if (!content) return url; // déjà /img/… ou lien externe
  const path = `img/${await hash12(new TextEncoder().encode(content))}.${EXT[mime] || "jpg"}`;
  files.set(path, { path, content, encoding: "base64" });
  return "/" + path;
}

async function prepare(post: any, files: Map<string, any>) {
  const p = { ...post };
  delete p._gh;
  p.status = "published";
  p.cover_url = await toRepoImage(p.cover_url || "", files);
  const body = String(p.body || "");
  let res = "", last = 0;
  for (const mm of body.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)) {
    res += body.slice(last, mm.index!) + `![${mm[1]}](${await toRepoImage(mm[2], files)})`;
    last = mm.index! + mm[0].length;
  }
  p.body = res + body.slice(last);
  return p;
}

const order = (l: any[]) =>
  l.sort((a, b) => String(b.published_at || b.created_at || "").localeCompare(String(a.published_at || a.created_at || "")));
const jsonFile = (l: any[]) => ({ path: JSON_PATH, content: JSON.stringify(order(l), null, 1) + "\n", encoding: "utf-8" as const });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!GH_TOKEN) throw new Error("Le secret GITHUB_TOKEN n’est pas configuré dans Supabase.");
    await checkAdmin(req);
    const { action, post, id, sb_id, purge, limit } = await req.json();
    const files = new Map<string, any>();
    let list = await readPosts();

    if (action === "upsert") {
      if (!post?.id || !post?.slug || !post?.title) throw new Error("Publication incomplète.");
      const p = await prepare(post, files);
      if (!p.published_at) p.published_at = new Date().toISOString();
      if (!p.created_at) p.created_at = p.published_at;
      list = list.filter((x) => x.id !== p.id);
      list.push(p);
      await commit([...files.values(), jsonFile(list)], `Publication : ${p.title}`);
      if (sb_id) await sb(`/rest/v1/posts?id=eq.${encodeURIComponent(sb_id)}`, { method: "DELETE" });
      return out({ ok: true, post: p });
    }

    if (action === "delete") {
      const x = list.find((y) => y.id === id);
      if (!x) return out({ ok: true });
      await commit([jsonFile(list.filter((y) => y.id !== id))], `Retrait : ${x.title}`);
      return out({ ok: true, post: x });
    }

    if (action === "migrate") {
      const rows = await sb(`/rest/v1/posts?status=eq.published&select=*`);
      const ids = new Set(list.map((x) => x.id)), slugs = new Set(list.map((x) => x.slug));
      let n = 0;
      const max = Math.max(1, Math.min(+limit || 5, 20)); // par lots, pour rester dans les limites de la fonction
      for (const r of rows) {
        if (ids.has(r.id) || slugs.has(r.slug)) continue;
        if (n >= max) break;
        list.push(await prepare(r, files));
        n++;
      }
      const reste = rows.filter((r: any) => !list.some((x) => x.id === r.id || x.slug === r.slug)).length;
      if (n) await commit([...files.values(), jsonFile(list)], `Migration de ${n} publications depuis Supabase`);
      let purged = 0;
      if (purge && !reste) {
        const inJson = new Set(list.map((x) => x.id));
        for (const r of rows) if (inJson.has(r.id)) { await sb(`/rest/v1/posts?id=eq.${r.id}`, { method: "DELETE" }); purged++; }
      }
      return out({ ok: true, migrated: n, images: files.size, total: list.length, remaining: reste, purged });
    }

    throw new Error("Action inconnue.");
  } catch (e) {
    return out({ error: String((e as Error).message || e) }, 400);
  }
});
