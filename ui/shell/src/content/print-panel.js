/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const HTML = "http://www.w3.org/1999/xhtml";

function element(doc, tag, text = "") {
  const node = doc.createElementNS(HTML, tag);
  if (text) node.textContent = text;
  return node;
}

function labelled(doc, text, control) {
  const label = element(doc, "label", text);
  label.append(control);
  return label;
}

function pageRanges(input) {
  if (!input.trim()) return [];
  return input.split(",").flatMap((part) => {
    const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    const first = Number(match?.[1]);
    const last = Number(match?.[2] ?? match?.[1]);
    if (
      !Number.isSafeInteger(first) ||
      first < 1 ||
      last < first ||
      last > 2147483647
    )
      throw new Error("Enter page numbers or ranges, such as 1–3 or 5.");
    return [first, last];
  });
}

function makeControls(doc) {
  const dialog = element(doc, "dialog");
  dialog.className = "astra-print-panel";
  dialog.setAttribute("aria-label", "Print");
  const preview = element(doc, "div");
  preview.className = "astra-print-preview";
  const controls = element(doc, "form");
  controls.className = "astra-print-controls";
  const title = element(doc, "h1", "Print");
  const destination = element(doc, "select");
  const pdf = element(doc, "option", "Save to PDF");
  pdf.value = "";
  destination.append(pdf);
  const orientation = element(doc, "select");
  for (const name of ["Portrait", "Landscape"])
    orientation.append(element(doc, "option", name));
  const pages = element(doc, "input");
  pages.placeholder = "All pages";
  const copies = element(doc, "input");
  Object.assign(copies, { type: "number", min: "1", max: "999", value: "1" });
  const background = element(doc, "input");
  background.type = "checkbox";
  const paper = element(doc, "select");
  const layout = element(doc, "select");
  for (const size of [1, 2, 4, 6, 9, 16])
    layout.append(element(doc, "option", String(size)));
  const colour = element(doc, "select");
  for (const name of ["Color", "Grayscale"])
    colour.append(element(doc, "option", name));
  const scale = element(doc, "input");
  Object.assign(scale, { type: "number", min: "10", max: "200", value: "100" });
  const headers = element(doc, "input");
  headers.type = "checkbox";
  const more = element(doc, "details");
  more.append(element(doc, "summary", "More settings"));
  for (const [text, field] of [
    ["Paper size", paper],
    ["Pages per sheet", layout],
    ["Color", colour],
    ["Scale (%)", scale],
    ["Headers and footers", headers],
    ["Print backgrounds", background],
  ])
    more.append(labelled(doc, text, field));
  const status = element(doc, "p", "Preparing preview…");
  status.setAttribute("role", "status");
  const footer = element(doc, "footer");
  const cancel = element(doc, "button", "Cancel");
  cancel.type = "button";
  const submit = element(doc, "button", "Save");
  submit.type = "submit";
  submit.disabled = true;
  footer.append(cancel, submit);
  controls.append(title);
  for (const [text, field] of [
    ["Destination", destination],
    ["Orientation", orientation],
    ["Pages", pages],
    ["Copies", copies],
  ])
    controls.append(labelled(doc, text, field));
  controls.append(more, status, footer);
  dialog.append(preview, controls);
  return {
    dialog,
    preview,
    controls,
    destination,
    orientation,
    pages,
    copies,
    background,
    paper,
    layout,
    colour,
    scale,
    headers,
    status,
    cancel,
    submit,
  };
}

function makePreviewBrowser(doc, source, windowInfo) {
  const preview = doc.createXULElement("browser");
  preview.setAttribute("type", "content");
  preview.setAttribute("printpreview", "true");
  preview.setAttribute("nodefaultsrc", "true");
  preview.setAttribute("aria-label", "Print preview");
  if (source.currentRemoteType) {
    preview.setAttribute("remote", "true");
    preview.setAttribute("remoteType", source.currentRemoteType);
  }
  if (windowInfo) {
    preview.openWindowInfo = windowInfo;
  } else {
    preview.setAttribute("initialBrowsingContextGroupId", source.group.id);
    const context = source.originAttributes.userContextId;
    if (context) preview.setAttribute("usercontextid", context);
    if (source.originAttributes.privateBrowsingId)
      preview.setAttribute("privatebrowsing", "true");
  }
  return preview;
}

function choosePdfPath(win, context) {
  const { Cc, Ci } = win;
  const picker = Cc["@mozilla.org/filepicker;1"].createInstance(
    Ci.nsIFilePicker,
  );
  picker.init(context, "Save PDF", Ci.nsIFilePicker.modeSave);
  picker.appendFilter("PDF document", "*.pdf");
  picker.defaultString = "document.pdf";
  picker.defaultExtension = "pdf";
  return new Promise((resolve) => {
    picker.open((result) => {
      const saved =
        result === Ci.nsIFilePicker.returnOK ||
        result === Ci.nsIFilePicker.returnReplace;
      resolve(saved ? picker.file?.path : null);
    });
  });
}

export function installPrintPanel(win, root) {
  const doc = root.ownerDocument;
  const utils = win.PrintUtils;
  const nativeStart = utils?.startPrintWindow;
  let closePanel = null;

  function open(context, options) {
    if (!context || !utils) return null;
    const {
      windowDotPrintOpenWindowInfo: windowInfo,
      printFrameOnly,
      printSelectionOnly,
    } = options ?? {};
    const source =
      windowInfo || printFrameOnly || printSelectionOnly
        ? context
        : context.top;
    closePanel?.();
    const origin = doc.activeElement;
    const ui = makeControls(doc);
    const app = root.querySelector(
      "iframe[data-astra-app-frame]",
    )?.contentDocument;
    if (app?.body) {
      const theme = app.defaultView.getComputedStyle(app.body);
      ui.dialog.style.fontFamily = theme.fontFamily;
      for (const [target, token] of [
        ["--print-panel", "--color-chrome"],
        ["--print-text", "--color-text"],
        ["--print-muted", "--color-label-secondary"],
        ["--print-control", "--color-raised"],
      ]) {
        const value = theme.getPropertyValue(token).trim();
        if (value) ui.dialog.style.setProperty(target, value);
      }
    }
    const browser = makePreviewBrowser(doc, source, windowInfo);
    let closed = false;
    let printing = false;
    let rendered = false;
    let refresh = Promise.resolve();
    let revision = 0;
    let initialPreview = 0;
    function close() {
      if (closed) return;
      closed = true;
      closePanel = null;
      win.clearTimeout(initialPreview);
      try {
        browser.frameLoader?.exitPrintPreview();
      } finally {
        ui.dialog.close();
        ui.dialog.remove();
        origin?.focus();
      }
    }
    closePanel = close;
    ui.cancel.addEventListener("click", close);
    ui.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    browser.addEventListener("DOMWindowClose", (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    browser.addEventListener("contextmenu", (event) => event.preventDefault());
    ui.preview.append(browser);
    root.append(ui.dialog);
    ui.dialog.showModal();

    const { Cc, Ci } = win;
    const print = Ci.nsIPrintSettings;
    const printers = new Map();
    let paperSizes = new Map();
    let pdfSizes = [];
    let paperRequest = 0;
    async function updatePaper() {
      const request = ++paperRequest;
      const destination = ui.destination.value;
      const option = element(doc, "option", "Default");
      option.value = "";
      ui.paper.replaceChildren(option);
      paperSizes = new Map();
      const info = await printers
        .get(destination)
        ?.printerInfo.catch(() => null);
      if (closed || request !== paperRequest) return;
      const available = destination ? (info?.paperList ?? []) : pdfSizes;
      paperSizes = new Map(available.map((size) => [size.id, size]));
      for (const size of paperSizes.values()) {
        const choice = element(doc, "option", size.name);
        choice.value = size.id;
        ui.paper.append(choice);
      }
    }
    function settings() {
      const printer = ui.destination.value;
      const value = utils.getPrintSettings(
        printer || utils.SAVE_TO_PDF_PRINTER,
        true,
      );
      value.printSilent = true;
      value.printSelectionOnly = !!printSelectionOnly;
      value.orientation =
        ui.orientation.selectedIndex === 1
          ? print.kLandscapeOrientation
          : print.kPortraitOrientation;
      value.pageRanges = pageRanges(ui.pages.value);
      value.numCopies = printer ? Number(ui.copies.value) : 1;
      value.numPagesPerSheet = Number(ui.layout.value);
      value.printInColor = ui.colour.selectedIndex === 0;
      value.shrinkToFit = Number(ui.scale.value) === 100;
      value.scaling = Number(ui.scale.value) / 100;
      const size = paperSizes.get(ui.paper.value);
      if (size) {
        value.paperSizeUnit = print.kPaperSizeInches;
        value.paperId = size.id;
        value.paperWidth = size.width / 72;
        value.paperHeight = size.height / 72;
      }
      if (!ui.headers.checked) {
        for (const key of [
          "headerStrLeft",
          "headerStrCenter",
          "headerStrRight",
          "footerStrLeft",
          "footerStrCenter",
          "footerStrRight",
        ])
          value[key] = "";
      }
      value.printBGColors = ui.background.checked;
      value.printBGImages = ui.background.checked;
      value.outputDestination = printer
        ? print.kOutputDestinationPrinter
        : print.kOutputDestinationFile;
      if (!printer) value.outputFormat = print.kOutputFormatPDF;
      return value;
    }
    function updatePreview() {
      const request = ++revision;
      const printer = !!ui.destination.value;
      ui.copies.disabled = !printer;
      ui.submit.textContent = printer ? "Print" : "Save";
      ui.submit.disabled = true;
      if (!ui.controls.checkValidity()) {
        ui.status.textContent = "Check the print settings and try again.";
        return;
      }
      refresh = refresh.then(async () => {
        if (closed || request !== revision) return;
        try {
          const result = await browser.frameLoader.printPreview(
            settings(),
            rendered || windowInfo ? null : source,
          );
          if (closed) return;
          rendered = true;
          if (request !== revision) return;
          const count = result.sheetCount;
          ui.status.textContent = `${count} ${count === 1 ? "sheet" : "sheets"}`;
          ui.submit.disabled = printing;
        } catch (error) {
          if (!closed && request === revision)
            ui.status.textContent =
              error instanceof Error && error.message.startsWith("Enter page")
                ? error.message
                : "Astra couldn’t prepare this page for printing.";
        }
      });
    }
    ui.controls.addEventListener("change", (event) => {
      if (event.target === ui.destination) void updatePaper();
      updatePreview();
    });
    ui.controls.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!rendered || ui.submit.disabled || printing || closed) return;
      printing = true;
      ui.submit.disabled = true;
      try {
        const value = settings();
        if (!ui.destination.value) {
          const path = await choosePdfPath(win, win.browsingContext);
          if (!path || closed) return;
          value.toFileName = path;
        }
        await browser.browsingContext.print(value);
        close();
      } catch {
        if (!closed) ui.status.textContent = "Astra couldn’t print this page.";
      } finally {
        printing = false;
        ui.submit.disabled = closed;
      }
    });
    try {
      const list = Cc["@mozilla.org/gfx/printerlist;1"].getService(
        Ci.nsIPrinterList,
      );
      void list.printers
        .then((available) => {
          if (closed) return;
          for (const printer of available) {
            const option = element(doc, "option", printer.name);
            option.value = printer.name;
            printers.set(option.value, printer);
            ui.destination.append(option);
          }
        })
        .catch(() => {});
      void list.fallbackPaperList
        .then((papers) => {
          if (closed) return;
          pdfSizes = papers;
          if (!ui.destination.value) void updatePaper();
        })
        .catch(() => {});
    } catch {}
    void updatePaper();
    initialPreview = win.setTimeout(updatePreview, 0);
    return browser;
  }

  if (utils) {
    utils.startPrintWindow = open;
    win.__astraPrint = (context) => !!open(context);
  }
  return () => {
    closePanel?.();
    if (utils?.startPrintWindow === open) {
      utils.startPrintWindow = nativeStart;
      delete win.__astraPrint;
    }
  };
}
