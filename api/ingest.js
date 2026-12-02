// Share-to-ingest endpoint: lets an iOS Shortcut (wired to the Share Sheet) drop
// a URL straight into the feed, the same way the in-app "add link" flow does —
// without a live Supabase session, since a Shortcut can't do the interactive OTP
// login. Auth here is a single static bearer token (the INGEST_TOKEN env var)
// rather than a user session, and the insert uses the Supabase service role key
// to bypass RLS, since there's no auth.uid() for the RLS policies to check
// against. This only ever serves ONE fixed account (INGEST_USER_ID) — it's built
// for personal use, not as a general multi-user API.
//
// Deliberately self-contained rather than sharing code with process-link.js: this
// codebase already keeps the dev-server (vite.config.js) and production
// (process-link.js) copies of this logic separate, so this follows the same
// pattern rather than introducing a shared module that risks touching the
// already-working client-facing endpoint.

const GRADIENT_PHOTOS = ["linear-gradient(135deg, #667eea 0%, #764ba2 100%)","linear-gradient(135deg, #f093fb 0%, #f5576c 100%)","linear-gradient(135deg, #4facfe 0%, #00f2fe 100%)","linear-gradient(135deg, #43e97b 0%, #38f9d7 100%)","linear-gradient(135deg, #fa709a 0%, #fee140 100%)","linear-gradient(135deg, #a18cd1 0%, #fbc2eb 100%)","linear-gradient(135deg, #fccb90 0%, #d57eeb 100%)","linear-gradient(135deg, #e0c3fc 0%, #8ec5fc 100%)","linear-gradient(135deg, #f5576c 0%, #ff9068 100%)","linear-gradient(160deg, #0093E9 0%, #80D0C7 100%)"];
const DEFAULT_CATEGORIES = ["📚 Read", "🎬 Watch", "🎧 Listen", "🎮 Play", "📝 Learn", "🔧 Build", "🌐 Explore"];

const stripCite = s => (s || "").replace(/<cite[^>]*>([\s\S]*?)<\/cite>/gi, "$1").replace(/<cite[^>]*\/>/gi, "").trim();
const sentenceTrunc = (text, max) => {
  if (!text || text.length <= max) return text || "";
  const cut = text.slice(0, max);
  const lastEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return lastEnd > max * 0.5 ? text.slice(0, lastEnd + 1) : cut.trimEnd() + "…";
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token || !process.env.INGEST_TOKEN || token !== process.env.INGEST_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!process.env.INGEST_USER_ID || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: "Ingest endpoint not configured" });
  }

  const { url, note } = req.body || {};
  if (!url || typeof url !== "string" || url.length > 2048) {
    return res.status(400).json({ error: "Invalid URL" });
  }
  if (note !== undefined && note !== null && (typeof note !== "string" || note.length > 500)) {
    return res.status(400).json({ error: "Note too long" });
  }

  const { createClient } = await import("@supabase/supabase-js");
  const sbAdmin = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const userId = process.env.INGEST_USER_ID;

  const { data: catsRow } = await sbAdmin.from("user_categories").select("categories").eq("user_id", userId).maybeSingle();
  const categoriesList = catsRow?.categories?.length ? catsRow.categories : DEFAULT_CATEGORIES;

  let domainKey = "";
  try {
    domainKey = new URL(url.startsWith("http") ? url : `https://${url}`).hostname.replace("www.", "");
  } catch { domainKey = url.slice(0, 30); }

  const rawUrl = url.startsWith("http") ? url : `https://${url}`;
  const isWikiUrl = /^https?:\/\/[a-z]{2,}\.wikipedia\.org\/wiki\//i.test(rawUrl);

  let fetchedUrl = rawUrl;
  if (!isWikiUrl) {
    try {
      const r = await fetch(rawUrl, {
        method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(3000),
        headers: { "User-Agent": "Mozilla/5.0 (compatible; DoScroll/1.0)" },
      });
      if (r.url && r.url !== rawUrl) fetchedUrl = r.url;
    } catch { /* keep original */ }
  }

  const ytMatch = fetchedUrl.match(
    /(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/
  );
  const ytVideoId = ytMatch ? ytMatch[1] : null;

  const wikiMatch = fetchedUrl.match(/^https?:\/\/([a-z]{2,})\.wikipedia\.org\/wiki\/([^?#]+)/i);
  const wikiLang = wikiMatch ? wikiMatch[1] : null;
  const wikiTitle = wikiMatch ? decodeURIComponent(wikiMatch[2]) : null;

  const [ytOembed, wikiData] = await Promise.all([
    ytVideoId
      ? fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(fetchedUrl)}&format=json`,
          { signal: AbortSignal.timeout(5000) }).then(r => r.json()).catch(() => null)
      : Promise.resolve(null),
    wikiTitle
      ? fetch(`https://${wikiLang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(wikiTitle)}`,
          { headers: { "User-Agent": "DoScroll/1.0" }, signal: AbortSignal.timeout(5000) })
          .then(r => r.json()).catch(() => null)
      : Promise.resolve(null),
  ]);

  const validWiki = wikiData?.extract && wikiData?.title ? wikiData : null;
  const wikiSummary = validWiki ? sentenceTrunc(validWiki.extract, 400) : null;
  const wikiPageTitle = validWiki?.title || null;
  const wikiArticleName = !validWiki && wikiTitle
    ? wikiTitle.replace(/_/g, " ").replace(/\(.*?\)/g, "").trim()
    : null;
  const isWikiPath = !!(validWiki || wikiArticleName);
  const ytContext = ytOembed ? `\nVideo title: "${ytOembed.title}" by ${ytOembed.author_name}` : "";
  const categoryInstruction = `Pick the single best category from this exact list: ${JSON.stringify(categoriesList)}. Return it exactly as written.`;

  const ogImagePromise = ytVideoId
    ? Promise.resolve(`https://img.youtube.com/vi/${ytVideoId}/hqdefault.jpg`)
    : validWiki?.thumbnail?.source
    ? Promise.resolve(validWiki.thumbnail.source)
    : fetch(fetchedUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; DoScroll/1.0)" },
        signal: AbortSignal.timeout(5000),
        redirect: "follow",
      }).then(r => r.text()).then(html => {
        const m =
          html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
          html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
          html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i) ||
          html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i);
        return m ? m[1] : null;
      }).catch(() => null);

  const microlinkPromise = ytVideoId || isWikiPath
    ? Promise.resolve(null)
    : fetch(
        `https://api.microlink.io?url=${encodeURIComponent(fetchedUrl)}&screenshot=true`,
        { signal: AbortSignal.timeout(8000) }
      ).then(r => r.json())
        .then(d => d?.data?.screenshot?.url || d?.data?.image?.url || null)
        .catch(() => null);

  const anthropicPromise = fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      ...(!isWikiPath ? { "anthropic-beta": "web-search-2025-03-05" } : {}),
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: isWikiPath ? 400 : 1000,
      ...(!isWikiPath ? { tools: [{ type: "web_search_20250305", name: "web_search" }] } : {}),
      messages: [{
        role: "user",
        content: validWiki
          ? `Given this Wikipedia article extract, pick the best category.\n\nTitle: ${validWiki.title}\nExtract: ${validWiki.extract.slice(0, 300)}\n\n${categoryInstruction}\n\nRespond with ONLY valid JSON: {"category": "..."}`
          : wikiArticleName
          ? `Generate metadata for a Wikipedia article about "${wikiArticleName}" for a content feed card.\n\n${note ? `User note: ${note}\n\n` : ""}Instructions:\n1. Use your knowledge of this topic to write a compelling, concise title (max 60 chars).\n2. Write a short summary of what this Wikipedia article covers (max 300 chars). Be specific.\n3. ${categoryInstruction}\n\nRespond with ONLY valid JSON, no markdown backticks:\n{"title": "...", "summary": "...", "category": "..."}`
          : `Analyze this URL and generate metadata for a content feed card.\n\nURL: ${fetchedUrl}${ytContext}\n${note ? `User note: ${note}\n` : ""}\nInstructions:\n1. Search the web for this URL to understand what the content is about.\n2. Generate a compelling, concise title (max 60 chars).\n3. Generate a short summary of what this content is about (max 300 chars). Be specific about what the reader/viewer/listener will get from this content.\n4. ${categoryInstruction}\n\nRespond with ONLY valid JSON, no markdown backticks, no preamble:\n{"title": "...", "summary": "...", "category": "..."}`,
      }],
    }),
  });

  try {
    const [apiRes, ogImage, mlImage] = await Promise.all([anthropicPromise, ogImagePromise, microlinkPromise]);
    const data = await apiRes.json();

    const textBlock = data.content?.filter(b => b.type === "text").map(b => b.text).join("") || "";
    const clean = textBlock.replace(/```json|```/g, "").trim();
    let parsed;
    try {
      const jsonMatch = clean.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : clean);
    } catch {
      parsed = {
        title: domainKey,
        summary: `Content from ${domainKey}. Add a note to remind yourself what this is about.`,
        category: categoriesList[0] || "🌐 Explore",
      };
    }

    const ytFallback = ytOembed ? { title: ytOembed.title, author: ytOembed.author_name } : null;
    const title = (wikiPageTitle || parsed.title || ytFallback?.title || domainKey)
      .replace(/<cite[^>]*>([\s\S]*?)<\/cite>/gi, "$1").replace(/<cite[^>]*\/>/gi, "").trim().slice(0, 80);
    const summary = sentenceTrunc(stripCite(wikiSummary || parsed.summary || (ytFallback ? `YouTube video by ${ytFallback.author}` : "")), 400);
    const photo = ogImage || mlImage || GRADIENT_PHOTOS[Math.floor(Math.random() * GRADIENT_PHOTOS.length)];
    const category = parsed.category || categoriesList[0] || "🌐 Explore";

    const row = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      user_id: userId,
      url, title, summary, photo, category,
      note: note || null,
      starred: false, hidden: false, hidden_until: null, archived: false,
      comments: [], created_at: Date.now(), domain: domainKey,
    };

    const { data: inserted, error } = await sbAdmin.from("posts").insert(row).select().single();
    if (error) {
      console.error("ingest insert error:", error);
      return res.status(500).json({ error: error.message });
    }
    res.status(200).json({ ok: true, post: inserted });
  } catch (err) {
    console.error("ingest error:", err);
    res.status(500).json({ error: "Failed to process link" });
  }
}
