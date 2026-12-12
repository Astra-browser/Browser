export const SAIL_PATH =
  "M75.62,18 L75.62,234 L179.30,218.88 C187.94,147.60 133.94,56.88 97.22,24.48";

function edge(x: number, y: number, dx: number, dy: number, bend: number): string {
  const point = (t: number, n = 0) => `${x + dx * t - dy * n},${y + dy * t + dx * n}`;
  if (!bend) return ` L${point(1)}`;
  const b = bend / 36;
  return (
    ` L${point(0.38)} C${point(0.44)} ${point(0.44, b * 0.3)} ${point(0.36, b * 0.5)}` +
    ` C${point(0.15, b * 1.5)} ${point(0.85, b * 1.5)} ${point(0.64, b * 0.5)}` +
    ` C${point(0.56, b * 0.3)} ${point(0.56)} ${point(0.62)} L${point(1)}`
  );
}

export const SAIL_PIECES = Array.from({ length: 18 }, (_, index) => {
  const col = index % 3,
    row = Math.floor(index / 3);
  const x = 75 + col * 36,
    y = 18 + row * 36;
  const sign = (boundary: number) => ((boundary + col) % 2 ? 6 : -6);
  const vertical = (boundary: number) => ((boundary + row) % 2 ? 6 : -6);
  const clip =
    `M${x},${y}` +
    edge(x, y, 36, 0, row ? sign(row) : 0) +
    edge(x + 36, y, 0, 36, col < 2 ? vertical(col + 1) : 0) +
    edge(x + 36, y + 36, -36, 0, row < 5 ? -sign(row + 1) : 0) +
    edge(x, y + 36, 0, -36, col ? -vertical(col) : 0) +
    " Z";
  const order = (index * 7) % 18;
  const rank = index - Number(index > 2) - Number(index > 5);
  const angle = (rank / 16) * Math.PI * 2 + Math.sin(rank * 2.4) * 0.15;
  return {
    index,
    clip,
    order,
    centerX: x + 18,
    centerY: y + 18,
    x: 128 - (x + 18) + Math.cos(angle) * (85 + ((rank * 13) % 9) * 17),
    y: 126 - (y + 18) + Math.sin(angle) * (80 + ((rank * 7) % 9) * 17),
    turn: (index % 2 ? 1 : -1) * (40 + index * 13),
  };
});
