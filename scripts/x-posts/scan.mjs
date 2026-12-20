// Resume each public profile independently. A pinned post cannot establish overlap.
export async function scan(store, handle, older, request, now = new Date().toISOString()) {
  const s = store.get(handle);
  let cursor = older ? s.next : s.resume?.cursor || null;
  if (older && !cursor) return 0;
  const target = s.latest;
  const seen = new Set();
  let latest = older ? null : s.resume?.latest, count = 0;
  do {
    seen.add(cursor);
    const {posts,next,avatar,warnings=[],empty} = await request(handle, cursor);
    // Teapawt sometimes answers "No items found" for a page that has posts a
    // few minutes later. Only the same older page coming back empty on three
    // separate runs ends this account's history; until then the run reports
    // it and the next one asks again. An empty first page is an account with
    // no posts, as before.
    if (empty && cursor) {
      if (!older) throw Error('Empty profile page');
      const tries = s.empty?.cursor === cursor ? s.empty.tries + 1 : 1;
      if (tries < 3) {
        s.empty = {cursor, tries};
        store.commit(handle, s, []);
        // Not a failure: collect.mjs lists it as waiting, and the run goes on.
        throw Object.assign(Error('Empty history page, try ' + tries + ' of 3'), {waiting:true});
      }
      s.empty = undefined;
      s.next = null;
      s.historyAt = now;
      store.commit(handle, s, []);
      return count;
    }
    if (older) s.empty = undefined;
    count += posts.length;
    if (avatar) s.avatar = avatar;
    const ids = posts.filter(p => !p.pinned).map(p => p.id);
    for (const id of ids) if (!latest || BigInt(id) > BigInt(latest)) latest = id;
    const joined = target && ids.includes(target);
    const crossed = target && ids.some(id => BigInt(id) < BigInt(target));
    if (warnings.length || (next && (seen.has(next) || (older && s.recentCursors?.includes(next))))) {
      store.commit(handle, s, posts);
      throw Error(warnings[0] || 'Repeated cursor');
    }
    if (older || !s.checked) {
      if (older) s.recentCursors = [...(s.recentCursors || []),cursor].slice(-12);
      s.next = next;
      s.historyAt = now;
    }
    if (!older && (!target || joined || crossed || !next)) {
      if (target && !joined) s.pending = 'No overlap on ' + now.slice(0,10);
      if (latest && (!target || BigInt(latest) > BigInt(target))) s.latest = latest;
      s.checked = s.resume?.started || now;
      s.resume = undefined;
      cursor = null;
    } else cursor = older ? null : next;
    // Very long absences can span more than one bounded scan. Preserve the
    // previous target until a later invocation actually meets it.
    if (seen.size >= 25 && cursor) s.resume = {cursor, latest, started:s.resume?.started || now};
    store.commit(handle, s, posts);
    if (seen.size >= 25 && cursor) throw Error('Catch-up unfinished, run sync again');
  } while (cursor);
  return count;
}
