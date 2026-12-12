import { reducedMotion } from "$shared/lib/motion";

const vertex = `
attribute vec2 position;
varying vec2 uv;
void main() {
  uv = position * 0.5 + 0.5;
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const fragment = `
precision highp float;
varying vec2 uv;
uniform sampler2D surface;
uniform float elapsed;
uniform float aspect;
void main() {
  float rise = 1.0 - pow(1.0 - clamp(elapsed / 7.0, 0.0, 1.0), 3.0);
  vec2 point = (uv - 0.5) * vec2(aspect, 1.0);
  vec2 centre = vec2(0.0, -1.75 + 0.5 * rise);
  float radius = 1.10;
  vec2 disc = (point - centre) / radius;
  float distance = length(disc);
  vec3 blue = vec3(0.10, 0.44, 1.0);
  if (distance > 1.0) {
    float glow = exp(-(distance - 1.0) * 130.0) * 0.72
      + exp(-(distance - 1.0) * 28.0) * 0.11;
    gl_FragColor = vec4(blue, glow);
    return;
  }
  vec3 normal = vec3(disc, sqrt(max(0.0, 1.0 - dot(disc, disc))));
  float tilt = 0.21;
  vec3 rotated = vec3(
    cos(tilt) * normal.x + sin(tilt) * normal.y,
    -sin(tilt) * normal.x + cos(tilt) * normal.y,
    normal.z
  );
  float longitude = atan(rotated.z, rotated.x) / 6.283185 + elapsed * 0.0025;
  float latitude = asin(rotated.y) / 3.141593 + 0.5;
  vec3 land = texture2D(surface, vec2(fract(longitude + 0.5), latitude)).rgb;
  float sunlight = max(0.0, dot(normal, normalize(vec3(-0.1, 0.62, -0.78))));
  float rim = pow(1.0 - normal.z, 7.0);
  vec3 color = land * (0.035 + sunlight * 0.50)
    + vec3(0.002, 0.006, 0.016)
    + blue * rim * (0.30 + sunlight);
  gl_FragColor = vec4(color, 1.0);
}
`;

export function createEarth(canvas: HTMLCanvasElement, imageUrl: string) {
  const context = canvas.getContext("webgl", {
    alpha: true,
    antialias: false,
    premultipliedAlpha: false,
    powerPreference: "low-power",
  });
  if (!context) return null;
  const gl: WebGLRenderingContext = context;

  function compile(type: number, source: string) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    gl.deleteShader(shader);
    return null;
  }

  const vertexShader = compile(gl.VERTEX_SHADER, vertex);
  const fragmentShader = compile(gl.FRAGMENT_SHADER, fragment);
  const program = gl.createProgram();
  if (!vertexShader || !fragmentShader || !program) {
    if (vertexShader) gl.deleteShader(vertexShader);
    if (fragmentShader) gl.deleteShader(fragmentShader);
    if (program) gl.deleteProgram(program);
    return null;
  }
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const buffer = gl.createBuffer();
  const texture = gl.createTexture();
  if (!buffer || !texture) {
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const position = gl.getAttribLocation(program, "position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.uniform1i(gl.getUniformLocation(program, "surface"), 0);
  gl.uniform1f(gl.getUniformLocation(program, "aspect"), canvas.width / canvas.height);
  const elapsed = gl.getUniformLocation(program, "elapsed");
  const image = new Image();
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;
  let clock = 0;
  let last = 0;
  let active = true;
  let loaded = false;
  let disposed = false;

  function draw(now: number) {
    frame = 0;
    if (disposed || !loaded || document.hidden) return;
    const still = reducedMotion();
    if (now - last >= 1000 / 30 || still) {
      clock += last ? Math.min(now - last, 100) / 1000 : 0;
      last = now;
      gl.uniform1f(elapsed, still ? 10 : clock);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      canvas.dataset.rendered ||= "true";
    }
    if (active && !still) frame = requestAnimationFrame(draw);
  }

  function refresh() {
    cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
    if (!disposed && loaded && !document.hidden && active) {
      frame = requestAnimationFrame(draw);
    }
  }

  image.onload = () => {
    if (disposed) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
    loaded = true;
    refresh();
  };
  image.onerror = () => (canvas.dataset.failed = "true");
  image.src = imageUrl;
  document.addEventListener("visibilitychange", refresh);
  media.addEventListener("change", refresh);
  const observer = new MutationObserver(refresh);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-reduce-motion"],
  });

  return {
    setActive(value: boolean) {
      active = value;
      refresh();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      image.onload = null;
      image.onerror = null;
      image.src = "";
      observer.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      media.removeEventListener("change", refresh);
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
