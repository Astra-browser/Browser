export async function runTabContextAction(win, host, action, id) {
  const windowId = host.__bindCurrentWindow?.(win);
  if (!windowId || typeof id !== "string") return { accepted: false };
  const result = await host.Tabs.list({ window_id: windowId });
  const rows = result.tabs ?? [];
  const tab = rows.find((row) => row.astra_tab_id === id);
  if (!tab) return { accepted: false };
  if (rows.find((row) => row.selected)?.space_id !== tab.space_id)
    return { accepted: false };
  const args = { astra_tab_id: id };
  let out;
  if (action === "above" || action === "below") {
    const created = await host.Tabs.create({
      window_id: windowId,
      dedupe: false,
    });
    const createdId = created.astra_tab_id;
    if (created.error || !createdId) return { accepted: false };
    const fresh = (await host.Tabs.list({ window_id: windowId })).tabs ?? [];
    const siblings = fresh.filter(
      (row) => row.space_id === tab.space_id && row.astra_tab_id !== createdId,
    );
    const at = siblings.findIndex((row) => row.astra_tab_id === id);
    out = await host.Tabs.move({
      astra_tab_id: createdId,
      index: Math.max(0, at + (action === "below" ? 1 : 0)),
    });
  } else if (action === "start") {
    out = await host.Tabs.move({ ...args, index: 0 });
  } else if (action === "unload") {
    const other = rows.find(
      (row) => row.astra_tab_id !== id && row.space_id === tab.space_id,
    );
    if (tab.selected && !other)
      await host.Tabs.create({ window_id: windowId, dedupe: false });
    else if (tab.selected)
      await host.Tabs.select({ astra_tab_id: other.astra_tab_id });
    out = await host.Tabs.discard(args);
  } else if (action === "window") {
    const native = [...(win.gBrowser?.tabs ?? [])].find(
      (entry) => entry.getAttribute("astra-tab-id") === id,
    );
    if (!native || typeof win.gBrowser?.replaceTabWithWindow !== "function")
      return { accepted: false };
    win.gBrowser.replaceTabWithWindow(native);
    return { accepted: true };
  } else if (action === "duplicates") {
    if (!tab.url || tab.url === "about:blank") return { accepted: false };
    for (const row of rows) {
      if (
        row.astra_tab_id !== id &&
        row.url === tab.url &&
        row.space_id === tab.space_id
      ) {
        const closed = await host.Tabs.close({
          astra_tab_id: row.astra_tab_id,
        });
        if (closed.error) return { accepted: false };
      }
    }
    return { accepted: true };
  } else return { accepted: false };
  return { accepted: !out?.error && out?.accepted !== false };
}
