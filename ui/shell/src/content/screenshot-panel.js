import { applyPanelTheme } from "./panel-theme.js";
const HTML = "http://www.w3.org/1999/xhtml";

export function createScreenshotPanel(win, root) {
  let panel = null;
  let generation = 0;
  const close = () => {
    generation++;
    panel?.close();
    panel?.remove();
    panel = null;
  };
  return {
    async open(browser, raw) {
      close();
      const epoch = generation;
      await new Promise((resolve) =>
        win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)),
      );
      if (epoch !== generation) return;
      if (!raw || ![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite))
        throw new Error("Invalid capture area");
      const bounds = browser.getBoundingClientRect();
      const x = Math.max(0, raw.x),
        y = Math.max(0, raw.y);
      const width = Math.min(raw.width, bounds.width - x),
        height = Math.min(raw.height, bounds.height - y);
      if (width < 1 || height < 1) throw new Error("Empty capture area");
      const scale = Math.min(
        win.devicePixelRatio || 1,
        2,
        Math.sqrt(16000000 / (width * height)),
      );
      const bitmap =
        await browser.browsingContext.currentWindowGlobal.drawSnapshot(
          new win.DOMRect(x, y, width, height),
          scale,
          "#ffffff",
        );
      if (generation !== epoch) {
        bitmap.close();
        return;
      }
      const doc = win.document;
      const canvas = doc.createElementNS(HTML, "canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      bitmap.close();
      panel = doc.createElementNS(HTML, "dialog");
      panel.className = "astra-screenshot-panel";
      applyPanelTheme(panel, browser);
      panel.setAttribute("aria-label", "Screenshot");
      const title = doc.createElementNS(HTML, "h2");
      title.textContent = "Screenshot";
      const status = doc.createElementNS(HTML, "p");
      status.setAttribute("role", "status");
      const footer = doc.createElementNS(HTML, "footer");
      const cancel = doc.createElementNS(HTML, "button");
      cancel.textContent = "Close";
      cancel.onclick = close;
      const save = doc.createElementNS(HTML, "button");
      save.textContent = "Save PNG";
      save.onclick = async () => {
        save.disabled = true;
        try {
          const { Cc, Ci } = win;
          const picker = Cc["@mozilla.org/filepicker;1"].createInstance(
            Ci.nsIFilePicker,
          );
          picker.init(
            win.browsingContext,
            "Save Screenshot",
            Ci.nsIFilePicker.modeSave,
          );
          picker.appendFilter("PNG image", "*.png");
          picker.defaultString = "Astra Screenshot.png";
          picker.defaultExtension = "png";
          const path = await new Promise((resolve) =>
            picker.open((result) =>
              resolve(
                [
                  Ci.nsIFilePicker.returnOK,
                  Ci.nsIFilePicker.returnReplace,
                ].includes(result)
                  ? picker.file?.path
                  : null,
              ),
            ),
          );
          if (!path || epoch !== generation) return;
          const blob = await new Promise((resolve) =>
            canvas.toBlob(resolve, "image/png"),
          );
          if (!blob) throw new Error("Screenshot encoding failed");
          await win.IOUtils.write(
            path,
            new Uint8Array(await blob.arrayBuffer()),
          );
          status.textContent = "Screenshot saved";
        } catch {
          status.textContent = "The screenshot could not be saved. Try again.";
        } finally {
          save.disabled = false;
        }
      };
      footer.append(cancel, save);
      panel.append(title, canvas, status, footer);
      panel.addEventListener("cancel", close, { once: true });
      root.append(panel);
      panel.showModal();
      save.focus();
    },
    dispose: close,
  };
}
