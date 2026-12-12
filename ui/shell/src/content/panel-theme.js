export function applyPanelTheme(panel, frame) {
  const doc = frame?.contentDocument;
  if (!doc?.body) return;
  const theme = doc.defaultView.getComputedStyle(doc.body);
  panel.style.fontFamily = theme.fontFamily;
  panel.style.colorScheme =
    doc.documentElement.dataset.theme === "dark" ? "dark" : "light";
  for (const [target, token] of [
    ["--panel-surface", "--color-float"],
    ["--panel-text", "--color-text"],
    ["--panel-control", "--color-raised"],
    ["--panel-border", "--color-border"],
    ["--panel-accent", "--color-accent"],
    ["--panel-on-accent", "--color-on-accent"],
    ["--panel-selected", "--row-active"],
    ["--panel-radius", "--radius-panel"],
    ["--panel-control-radius", "--radius-control-compact"],
    ["--panel-shadow", "--shadow-menu"],
    ["--panel-scrim", "--overlay-scrim"],
  ]) {
    const value = theme.getPropertyValue(token).trim();
    if (value) panel.style.setProperty(target, value);
  }
}
