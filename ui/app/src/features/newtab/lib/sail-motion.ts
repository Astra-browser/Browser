import { SAIL_PIECES } from "./sail-pieces";

export function sailMotion(svg: SVGSVGElement, settled: () => void) {
  let animations: Animation[] = [];
  let epoch = 0;
  let paused = false;
  const pieces = [...svg.querySelectorAll<SVGGElement>("[data-sail-piece]")];
  function cancel() {
    epoch++;
    for (const animation of animations) animation.cancel();
    animations = [];
  }
  function move(scatter: boolean) {
    const starts = pieces.map((piece) => {
      const css = getComputedStyle(piece);
      return { transform: css.transform, opacity: css.opacity };
    });
    const canvas = svg.closest(".newtab")?.getBoundingClientRect();
    const screen = svg.getScreenCTM();
    cancel();
    const current = epoch;
    animations = pieces.map((piece, index) => {
      const spec = SAIL_PIECES[index];
      if (!spec) throw new Error("Sail piece geometry is missing");
      let x = spec.x,
        y = spec.y;
      if (canvas && screen && canvas.width > 320 && canvas.height > 320) {
        const rank = index - Number(index > 2) - Number(index > 5);
        const target = new DOMPoint(
          canvas.left +
            40 +
            (((rank % 4) + 0.5) / 4) * (canvas.width - 80) +
            Math.sin(rank * 2.4) * 12,
          canvas.top +
            40 +
            ((Math.floor(rank / 4) + 0.5) / 4) * (canvas.height - 80) +
            Math.cos(rank * 2.4) * 12,
        ).matrixTransform(screen.inverse());
        x = target.x - spec.centerX;
        y = target.y - spec.centerY;
      }
      const transform = `translate(${x}px, ${y}px) rotate(${spec.turn}deg) scale(.72)`;
      const keyframes = scatter
        ? [starts[index]!, { transform, opacity: 0.3 }]
        : [
            starts[index]!,
            {
              transform: `translate(${-spec.x * 0.16}px, ${-18 - spec.order * 2}px) rotate(${-spec.turn * 0.16}deg) scale(.94)`,
              opacity: 0.9,
              offset: 0.72,
            },
            { transform: "none", opacity: 1 },
          ];
      const animation = piece.animate(keyframes, {
        duration: scatter ? 480 + (index % 3) * 50 : 580 + (index % 4) * 45,
        delay: scatter ? (index % 3) * 12 : spec.order * 55,
        easing: scatter ? "cubic-bezier(.16,1,.3,1)" : "cubic-bezier(.22,.7,.25,1)",
        fill: "both",
      });
      if (paused) animation.pause();
      return animation;
    });
    if (!scatter)
      void Promise.all(animations.map((animation) => animation.finished))
        .then(() => {
          if (epoch !== current) return;
          cancel();
          settled();
        })
        .catch(() => {});
  }
  return {
    scatter: () => move(true),
    assemble: () => move(false),
    pause(value: boolean) {
      paused = value;
      for (const animation of animations) {
        if (value && animation.playState === "running") animation.pause();
        else if (!value && animation.playState === "paused") animation.play();
      }
    },
    destroy: cancel,
  };
}
