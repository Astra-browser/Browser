import { applyPanelTheme } from "./panel-theme.js";
const HTML = "http://www.w3.org/1999/xhtml";
const properties = [
  "display",
  "position",
  "width",
  "height",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "padding",
  "margin",
  "border-radius",
  "box-shadow",
  "transform",
];

export function createHomeInspector(win, root) {
  let panel = null;
  let stop = null;
  function close() {
    stop?.();
    stop = null;
    panel?.close();
    panel?.remove();
    panel = null;
  }
  return {
    open(frame) {
      close();
      const source = frame.contentDocument?.querySelector(".newtab");
      if (!source) throw new Error("Home is no longer open");
      const doc = win.document;
      const node = (tag, text = "") => {
        const element = doc.createElementNS(HTML, tag);
        element.textContent = text;
        return element;
      };
      panel = node("dialog");
      panel.className = "astra-home-inspector";
      applyPanelTheme(panel, frame);
      panel.setAttribute("aria-label", "Inspect Home Page");
      const header = node("header");
      const title = node("h2", "Inspect Home Page");
      const refresh = node("button", "Refresh");
      const dismiss = node("button", "Close");
      dismiss.onclick = close;
      header.append(title, refresh, dismiss);
      const body = node("div");
      body.className = "astra-inspector-body";
      const tree = node("div");
      tree.className = "astra-inspector-tree";
      tree.setAttribute("role", "group");
      tree.setAttribute("aria-label", "Page elements");
      const detail = node("div");
      const heading = node("h3", "Select an element");
      const markup = node("pre");
      markup.setAttribute("aria-label", "Element markup");
      const styles = node("dl");
      detail.append(heading, markup, styles);
      body.append(tree, detail);
      panel.append(header, body);
      function select(element, button) {
        for (const row of tree.querySelectorAll("button"))
          row.setAttribute("aria-pressed", String(row === button));
        heading.textContent = element.localName;
        markup.textContent = element.outerHTML.slice(0, 50000);
        styles.replaceChildren();
        const computed = frame.contentWindow.getComputedStyle(element);
        for (const property of properties)
          styles.append(
            node("dt", property),
            node("dd", computed.getPropertyValue(property)),
          );
      }
      function render() {
        tree.replaceChildren();
        let count = 0;
        function visit(element, depth) {
          if (++count > 800) return;
          const label =
            element.localName +
            (element.id ? `#${element.id}` : "") +
            [...element.classList].map((name) => `.${name}`).join("");
          const button = node("button", label);
          button.style.paddingInlineStart = `${10 + Math.min(depth, 15) * 12}px`;
          button.title = label;
          button.setAttribute("aria-pressed", "false");
          button.onclick = () => select(element, button);
          tree.append(button);
          if (element === source) select(element, button);
          for (const child of element.children) visit(child, depth + 1);
        }
        visit(source, 0);
      }
      refresh.onclick = render;
      panel.addEventListener("cancel", close, { once: true });
      const observer = new win.MutationObserver(() => {
        if (!source.isConnected) close();
      });
      observer.observe(frame.contentDocument.body, {
        childList: true,
        subtree: true,
      });
      stop = () => observer.disconnect();
      render();
      root.append(panel);
      panel.showModal();
      dismiss.focus();
    },
    dispose: close,
  };
}
