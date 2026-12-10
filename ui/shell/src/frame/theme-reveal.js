export function revealMask(width, height, x, y, radius) {
  const points = [
    `0px 0px`,
    `${width}px 0px`,
    `${width}px ${height}px`,
    `0px ${height}px`,
    `0px 0px`,
  ];
  for (let i = 0; i <= 64; i++) {
    const angle = (i * Math.PI) / 32;
    points.push(
      `${x + Math.cos(angle) * radius}px ${y + Math.sin(angle) * radius}px`,
    );
  }
  return `polygon(evenodd, ${points.join(",")})`;
}

export function createThemeReveal(win, root) {
  let origin = null,
    layer = null,
    motion = null,
    timeout = 0,
    generation = 0;
  function clear() {
    generation++;
    motion?.cancel();
    motion = null;
    layer?.remove();
    layer = null;
    origin = null;
    win.clearTimeout(timeout);
    win.removeEventListener("resize", clear);
  }
  return {
    async prepare(x, y, reduced) {
      clear();
      if (reduced || win.matchMedia("(prefers-reduced-motion: reduce)").matches)
        return true;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return true;
      const epoch = generation,
        width = win.innerWidth,
        height = win.innerHeight;
      origin = {
        x: Math.max(0, Math.min(width, x)),
        y: Math.max(0, Math.min(height, y)),
        width,
        height,
      };
      win.addEventListener("resize", clear);
      timeout = win.setTimeout(clear, 2000);
      try {
        const scale = Math.min(1, Math.sqrt(16000000 / (width * height)));
        const bitmap =
          await win.browsingContext.currentWindowGlobal.drawSnapshot(
            new win.DOMRect(0, 0, width, height),
            scale,
            "#ffffff",
          );
        if (epoch !== generation) {
          bitmap.close();
          return false;
        }
        layer = win.document.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "canvas",
        );
        layer.width = bitmap.width;
        layer.height = bitmap.height;
        layer.getContext("2d").drawImage(bitmap, 0, 0);
        bitmap.close();
        layer.setAttribute("data-theme-reveal", "");
        Object.assign(layer.style, {
          position: "fixed",
          inset: "0",
          width: `${width}px`,
          height: `${height}px`,
          zIndex: "2147483646",
          pointerEvents: "none",
          contain: "strict",
        });
        root.appendChild(layer);
      } catch {
        if (epoch !== generation) return false;
        clear();
      }
      return true;
    },
    reveal() {
      if (!origin || !layer || motion) return;
      const { x, y, width, height } = origin,
        epoch = generation;
      const radius =
        Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) + 2;
      motion = layer.animate(
        [
          { clipPath: revealMask(width, height, x, y, 0) },
          { clipPath: revealMask(width, height, x, y, radius) },
        ],
        {
          duration: 650,
          easing: "cubic-bezier(.22,.61,.36,1)",
          fill: "forwards",
        },
      );
      const settled = () => {
        if (epoch === generation) clear();
      };
      void motion.finished.then(settled, settled);
    },
    dispose: clear,
  };
}
