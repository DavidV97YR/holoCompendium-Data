// Read free public Teapawt profile pages only. No credentials or paid API.
const origin = 'https://teapawt.net';

function decode(s) {
  const chars = { amp:'&', quot:'"', apos:"'", lt:'<', gt:'>', nbsp:' ' };
  return s.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (full, code) => {
    if (code[0] !== '#') return chars[code.toLowerCase()];
    const n = Number(code.slice(1).replace(/^x/i, '0x'));
    return n <= 0x10ffff ? String.fromCodePoint(n) : full;
  });
}
const plain = s => decode(s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
const textOf = s => plain(s).replace(/\bteapawt\.net\/t\.co\//gi,'t.co/').replace(/\bteapawt\.net\//gi,'x.com/');
const media = /https:\/\/pbs\.twimg\.com\/(?:media|(?:amplify_video|ext_tw_video|tweet_video)_thumb)\/[a-zA-Z0-9_./-]+/g;
const imagesOf = s => [...new Set(s.match(media) || [])].slice(0, 4);
const avatarOf = s => s.match(/https:\/\/pbs\.twimg\.com\/profile_images\/[\w./-]+/)?.[0];
const dateOf = id => new Date(Number((BigInt(id) >> 22n) + 1288834974657n)).toISOString();

// The original post travels with the quote, even for authors outside the roster.
export function parseQuote(block) {
  const ref = block.match(/class="quote-link" href="\/(\w{1,15}\/status\/(\d{1,20}))(?:#m)?"/);
  if (!ref) return { quote:block.match(/href="\/(i\/status\/\d{1,20})"/)?.[1] || true };
  const quote = ref[1];
  const text = textOf(block.match(/<div class="quote-text\b[^>]*>([\s\S]*?)<\/div>/)?.[1] || '');
  const images = imagesOf(block);
  if (!text && !images.length) return { quote };
  const name = plain(block.match(/<a [^>]*class="fullname"[^>]*>([\s\S]*?)<\/a>/)?.[1] || '');
  const published = ref[2].length >= 16 ? dateOf(ref[2]) : undefined;
  return { quote, quotedPost:{ name, avatar:avatarOf(block), published, text, images } };
}

// Stop at the matching closing div. Media outside that block belongs to the parent.
function quoteBlock(item) {
  const start = item.search(/<div class="quote(?:\s|")/);
  if (start < 0) return '';
  const tail = item.slice(start);
  let depth = 0;
  for (const m of tail.matchAll(/<\/?div\b[^>]*>/g)) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (!depth) return tail.slice(0, m.index + m[0].length);
  }
  throw Error('Incomplete quote in Teapawt profile');
}

export function parsePage(html, handle) {
  // "Load newest" and "Load more" links are timeline items too: navigation,
  // not posts, so a page holding only those is an empty page.
  const parts = html.split(/<div class="timeline-item\b/)
    .filter((item, i) => !i || !item.split('"', 1)[0].split(/\s+/).includes('show-more'));
  const head = parts.shift();
  const avatar = avatarOf(head);
  const ended = /class="timeline-(?:end|none)|no more items|no more tweets|no more posts/i.test(html);
  if (!parts.length) {
    // Teapawt renders the profile card even when the account has no posts.
    // Do not mistake a generic empty search or blocked response for a profile.
    // The whole page, not only what comes before the first item: on an older
    // page the "No items found" heading follows the "Load newest" link.
    const owner = html.match(/class="profile-card-username"[^>]*>\s*@(\w{1,15})\s*<\/a>/i)?.[1];
    if (owner && owner.toLowerCase() !== handle.toLowerCase()) throw Error('Unexpected profile');
    const empty = owner && /class="timeline-none"[^>]*>\s*No items found\s*</i.test(html);
    const lastPage = /class="(?:error-panel|timeline-none|timeline-end)/.test(html) && /no more items|no more tweets|no more posts/i.test(html);
    // An older page answering "No items found" may be the end of what Teapawt
    // keeps, or a passing blank: scan() decides, over several runs.
    if (empty) return { posts:[], next:null, avatar, entries:0, warnings:[], empty:true };
    if (lastPage) return { posts:[], next:null, avatar, entries:0, warnings:[] };
    throw Error('Profile unavailable or format changed');
  }
  const posts = new Map(), warnings = [];
  for (const item of parts) {
    const labels = item.split('"', 1)[0].split(/\s+/);
    const first = item.split(/<div class="(?:quote\b|tweet-content\b)/, 1)[0];
    if (/class="(?:retweet-header|replying-to)\b/.test(first) ||
        labels.includes('thread-last') || labels.includes('thread-middle') ||
        (labels.includes('thread') && !labels.includes('thread-first'))) continue;
    const link = /<a class="tweet-link" href="\/(\w{1,15})\/status\/(\d{16,20})(?:#m)?"/.exec(first);
    if (!link) {
      if (/class="(?:tweet-link|tweet-body)"/.test(item)) warnings.push('Unrecognized post link');
      continue;
    }
    if (link[1].toLowerCase() !== handle.toLowerCase()) continue;
    const id = link[2], block = quoteBlock(item);
    const own = block ? item.replace(block, '') : item;
    const content = /<div class="tweet-content\b[^>]*>([\s\S]*?)<\/div>/.exec(own);
    if (!content) { warnings.push('Missing body for ' + id); continue; }
    const likes = own.match(/class="icon-heart"[^>]*><\/span>\s*([\d.,KMB]+)/)?.[1] || '';
    posts.set(id, { id, published:dateOf(id), text:textOf(content[1]), images:imagesOf(own), likes,
      ...(block && parseQuote(block)), ...(first.includes('class="pinned"') && { pinned:true }) });
  }
  if (!posts.size) warnings.push('No identifiable originals on this profile page');
  const more = [...html.matchAll(/class="show-more[^"]*">\s*<a href="([^"]+)"[^>]*>\s*Load more/gi)].at(-1);
  let next = null;
  if (more) {
    const u = new URL(decode(more[1]), origin + '/' + handle);
    if (u.origin !== origin || u.pathname.toLowerCase() !== '/' + handle.toLowerCase() ||
        !(next = u.searchParams.get('cursor'))) throw Error('Invalid profile cursor');
  } else if (!ended) warnings.push('Missing end marker or cursor');
  const originals = [...posts.values()];
  return { posts:originals, next, avatar, entries:parts.length, warnings,
    videos:videoLinks(html, originals) };
}

// X keeps the same numeric media ID in the poster and the MP4. A status
// page can contain replies and quotes, so never take the first video on it.
export function videoId(poster) {
  return /^https:\/\/pbs\.twimg\.com\/(?:amplify_video|ext_tw_video)_thumb\/(\d+)\//.exec(poster)?.[1];
}

export function videoLinks(html, posts) {
  const ids = new Set(posts.flatMap(p => p.images.concat(p.quotedPost?.images || [])).map(videoId).filter(Boolean));
  const videos = {}, sizes = new Map();
  if (!ids.size) return videos;
  for (const m of html.matchAll(/https:\/\/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\/(?:pu\/)?vid\/(?:avc1\/)?(\d+)x(\d+)\/[\w-]+\.mp4(?:\?tag=\d+)?/g)) {
    const [,id,w,h] = m, pixels = Number(w) * Number(h);
    if (!ids.has(id) || pixels <= (sizes.get(id) || 0)) continue;
    videos[id] = m[0];
    sizes.set(id,pixels);
  }
  return videos;
}

// Rebuild the URL from the roster handle and the cursor. Never follow arbitrary links.
async function readPage(url) {
  const res = await fetch(url, { redirect:'error', credentials:'omit', signal:AbortSignal.timeout(20000),
    headers:{'User-Agent':'holoCompendium/1.0 (+https://holocompendium.cc)', Accept:'text/html'} });
  if (!res.ok) throw Object.assign(Error('Teapawt HTTP ' + res.status), {status:res.status});
  return res.text();
}

export async function profile(handle, cursor) {
  if (!/^\w{1,15}$/.test(handle)) throw Error('Invalid handle');
  const url = new URL('/' + handle, origin);
  if (cursor) url.searchParams.set('cursor', cursor);
  return parsePage(await readPage(url), handle);
}
