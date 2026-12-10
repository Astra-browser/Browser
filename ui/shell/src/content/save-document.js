export async function saveHomeDocument(win, frame, signal) {
  const doc = frame.contentDocument;
  if (!doc?.querySelector(".newtab")) return { accepted: false };
  const { Cc, Ci } = win;
  const picker = Cc["@mozilla.org/filepicker;1"].createInstance(
    Ci.nsIFilePicker,
  );
  picker.init(
    win.browsingContext,
    "Save Astra Home",
    Ci.nsIFilePicker.modeSave,
  );
  picker.appendFilter("HTML document", "*.html");
  picker.defaultString = "Astra Home.html";
  picker.defaultExtension = "html";
  const target = await new Promise((resolve) =>
    picker.open((result) =>
      resolve(
        [Ci.nsIFilePicker.returnOK, Ci.nsIFilePicker.returnReplace].includes(
          result,
        )
          ? picker.file
          : null,
      ),
    ),
  );
  if (!target) return { accepted: true, cancelled: true };
  if (
    signal.aborted ||
    frame.contentDocument !== doc ||
    !doc.querySelector(".newtab")
  )
    return { accepted: false };
  const persist = Cc[
    "@mozilla.org/embedding/browser/nsWebBrowserPersist;1"
  ].createInstance(Ci.nsIWebBrowserPersist);
  persist.persistFlags =
    Ci.nsIWebBrowserPersist.PERSIST_FLAGS_REPLACE_EXISTING_FILES |
    Ci.nsIWebBrowserPersist.PERSIST_FLAGS_CLEANUP_ON_FAILURE;
  return new Promise((resolve, reject) => {
    const abort = () => {
      persist.cancelSave();
      finish(new Error("Export cancelled"));
    };
    function finish(error) {
      signal.removeEventListener("abort", abort);
      persist.progressListener = null;
      if (error) reject(error);
      else resolve({ accepted: true });
    }
    signal.addEventListener("abort", abort, { once: true });
    persist.progressListener = {
      QueryInterface: win.ChromeUtils.generateQI([
        "nsIWebProgressListener",
        "nsISupportsWeakReference",
      ]),
      onStateChange(_progress, _request, state, status) {
        if (
          !(state & Ci.nsIWebProgressListener.STATE_STOP) ||
          !(state & Ci.nsIWebProgressListener.STATE_IS_NETWORK)
        )
          return;
        finish(
          win.Components.isSuccessCode(status)
            ? null
            : new Error("Document export failed"),
        );
      },
      onProgressChange() {},
      onLocationChange() {},
      onStatusChange() {},
      onSecurityChange() {},
    };
    try {
      const resources = target.parent.clone();
      resources.append(`${target.leafName.replace(/\.html?$/i, "")}_files`);
      persist.saveDocument(
        doc,
        target,
        resources,
        "text/html",
        Ci.nsIWebBrowserPersist.ENCODE_FLAGS_ENCODE_BASIC_ENTITIES |
          Ci.nsIWebBrowserPersist.ENCODE_FLAGS_DISALLOW_LINE_BREAKING,
        80,
      );
    } catch (error) {
      finish(error);
    }
  });
}
