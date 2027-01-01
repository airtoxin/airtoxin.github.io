// Caustics（集光模様）
// 光点 → 薄い水槽 → 床 の順に並べ、波打つ水面で屈折した光が床に描く模様。
// 水面を格子に分けて格子点ごとに光線を 1 本追い、床に写った三角形の面積が
// 縮んだぶん明るく、広がったぶん暗くなる。面積がつぶれた所が細い光の線になる。
// その明るさを 5px の格子ごとに平均し、しきい値を超えた格子だけに点を打つ。

const TANK = 0.4; // 水槽の一辺 [m]
const DEPTH = 0.02; // 水深 [m]
const LIGHT = 0.8; // 光点の高さ [m]
const FLOOR = 0.6; // 水槽から床まで [m]
const INDEX = 1.333; // 水の屈折率
const DRIFT = 100; // 波が画面上を進む速さ [px/秒]。小さいほど穏やか
const THRESHOLD = 1.15; // 点を打つ明るさ（平らな水面を 1 とする）。大きいほど点が減る
const WAVE_PX = 150; // 画面上での波長の目安 [px]
const FOCUS = 1.15; // 大きいほど線が重なって網が複雑になる

const HOLD = 0.08; // しきい値の前後この幅では前の状態を保ち、点のちらつきを防ぐ
const CELL = 5; // 点の格子 [px]。index.js の CELL_SIZE と同じ
const GRID = 256; // 水面の高さを持つ格子（2 の累乗）
const MODES = 128; // 使う固有振動の数（1 辺あたり）

const gaussian = () =>
  Math.sqrt(-2 * Math.log(1 - Math.random())) *
  Math.cos(2 * Math.PI * Math.random());

// 四角い水槽の固有振動 cos(mπx/L)cos(nπy/L) の足し合わせで波を進める。
// 波の速さは水深・重力・表面張力から決まる（波長ごとに速さが違う）。
class Water {
  constructor() {
    const size = GRID * GRID;
    this.a = new Float64Array(size);
    this.b = new Float64Array(size);
    this.sum = new Float64Array(size);
    this.height = new Float32Array(size);
    this.k = new Float64Array(size);
    this.omega = new Float64Array(size);
    for (let n = 0; n < MODES; n++) {
      for (let m = 0; m < MODES; m++) {
        const k = (Math.PI / TANK) * Math.hypot(m, n);
        this.k[n * GRID + m] = k;
        this.omega[n * GRID + m] = Math.sqrt(
          (9.81 * k + 7.28e-5 * k ** 3) * Math.tanh(k * DEPTH),
        );
      }
    }
    const table = (f) => Float64Array.from({ length: GRID }, (_, i) => f(i));
    this.cos = table((i) => Math.cos((2 * Math.PI * i) / GRID));
    this.sin = table((i) => Math.sin((2 * Math.PI * i) / GRID));
    this.qcos = table((i) => Math.cos((Math.PI * i) / 2 / GRID));
    this.qsin = table((i) => Math.sin((Math.PI * i) / 2 / GRID));
    // シェーダー側の 3 次 B スプライン補間で波が低くなるぶんの補正
    this.pre = table((m) => 3 / (2 + Math.cos((Math.PI * m) / GRID)));
    const bits = Math.log2(GRID);
    this.rev = Uint16Array.from({ length: GRID }, (_, i) => {
      let r = 0;
      for (let j = 0; j < bits; j++) r |= ((i >> j) & 1) << (bits - 1 - j);
      return r;
    });
    this.re = new Float64Array(GRID);
    this.im = new Float64Array(GRID);
    this.time = 0;
  }

  // 波長 lambda を中心にした不規則な波。amplitude は平らな面から山までの高さ
  initialize(lambda, amplitude) {
    const k0 = (2 * Math.PI) / lambda;
    const spectrum = (k) => Math.exp(-((Math.log(k / k0) / 0.28) ** 2) / 2) / k;
    let power = 0;
    for (let n = 0; n < MODES; n++) {
      for (let m = n ? 0 : 1; m < MODES; m++) {
        power +=
          spectrum(this.k[n * GRID + m]) ** 2 / ((m ? 2 : 1) * (n ? 2 : 1));
      }
    }
    const scale = amplitude / Math.sqrt(2 * power);
    for (let i = 0; i < this.a.length; i++) {
      const s = this.k[i] ? spectrum(this.k[i]) * scale : 0;
      this.a[i] = s * gaussian();
      this.b[i] = s * gaussian();
    }
    this.time = 0;
  }

  next(dt) {
    this.time += dt;
    const { a, b, sum, omega, pre, time } = this;
    sum.fill(0);
    for (let n = 0; n < MODES; n++) {
      for (let m = 0; m < MODES; m++) {
        const i = n * GRID + m;
        if (Math.abs(a[i]) + Math.abs(b[i]) < 1e-9) continue;
        const t = omega[i] * time;
        sum[i] = (a[i] * Math.cos(t) + b[i] * Math.sin(t)) * pre[m] * pre[n];
      }
    }
    for (let n = 0; n < MODES; n += 2) {
      this.inverseCosine(n * GRID, (n + 1) * GRID, 1);
    }
    for (let m = 0; m < GRID; m += 2) this.inverseCosine(m, m + 1, GRID);
    this.height.set(sum);
  }

  // 逆コサイン変換を 2 本まとめて 1 回の FFT で計算する
  inverseCosine(o1, o2, stride) {
    const { sum, re, im, rev, cos, sin, qcos, qsin } = this;
    for (let m = 0; m < GRID; m++) {
      const a = sum[o1 + m * stride];
      const b = m ? sum[o1 + (GRID - m) * stride] : 0;
      const c = sum[o2 + m * stride];
      const d = m ? sum[o2 + (GRID - m) * stride] : 0;
      const w = m ? 0.5 : 1;
      const j = rev[m];
      re[j] = w * (a * qcos[m] + b * qsin[m] - c * qsin[m] + d * qcos[m]);
      im[j] = w * (a * qsin[m] - b * qcos[m] + c * qcos[m] + d * qsin[m]);
    }
    for (let len = 2; len <= GRID; len *= 2) {
      const half = len / 2;
      const step = GRID / len;
      for (let base = 0; base < GRID; base += len) {
        for (let j = 0; j < half; j++) {
          const wr = cos[j * step];
          const wi = sin[j * step];
          const p = base + j;
          const q = p + half;
          const xr = re[q] * wr - im[q] * wi;
          const xi = re[q] * wi + im[q] * wr;
          re[q] = re[p] - xr;
          im[q] = im[p] - xi;
          re[p] += xr;
          im[p] += xi;
        }
      }
    }
    for (let i = 0; i < GRID / 2; i++) {
      sum[o1 + 2 * i * stride] = re[i];
      sum[o2 + 2 * i * stride] = im[i];
      sum[o1 + (2 * i + 1) * stride] = re[GRID - 1 - i];
      sum[o2 + (2 * i + 1) * stride] = im[GRID - 1 - i];
    }
  }
}

const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
`;

const SCREEN_VERTEX = `${HEAD}
void main() {
  gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0, 1);
}`;

// 高さの格子 → 光線の格子点ごとの (高さ, x の傾き, y の傾き)
const SURFACE_FRAGMENT = `${HEAD}
uniform sampler2D height; uniform float rays; out vec4 color;
int mirror(int i) { return i < 0 ? -1 - i : i >= ${GRID} ? ${2 * GRID - 1} - i : i; }
void main() {
  vec2 u = (gl_FragCoord.xy - .5) / rays * ${GRID}. - .5, b = floor(u), f = u - b, g = 1. - f;
  vec2 w[4] = vec2[4](g*g*g/6., (4.-6.*f*f+3.*f*f*f)/6., (1.+3.*f+3.*f*f-3.*f*f*f)/6., f*f*f/6.);
  vec2 v[4] = vec2[4](-g*g/2., (3.*f*f-4.*f)/2., (1.+2.*f-3.*f*f)/2., f*f/2.);
  vec3 a = vec3(0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    float h = texelFetch(height, ivec2(mirror(int(b.x)-1+i), mirror(int(b.y)-1+j)), 0).r;
    a += h * vec3(w[i].x*w[j].y, v[i].x*w[j].y, w[i].x*v[j].y);
  }
  color = vec4(a.x * 1000., a.yz * ${GRID}. / ${TANK}, 1);
}`;

// 光線を水面と水槽の底で 2 回屈折させ、床に届いた位置へ頂点を置く
const LIGHT_VERTEX = `${HEAD}
uniform sampler2D surface; uniform int rays; uniform vec2 window; out vec2 source;
void main() {
  ivec2 q = ivec2(gl_VertexID % (rays + 1), gl_VertexID / (rays + 1));
  vec3 h = texelFetch(surface, q, 0).xyz;
  source = (vec2(q) / float(rays) - .5) * ${TANK};
  float z = h.x * .001;
  vec3 t = refract(normalize(vec3(source, z - ${LIGHT})), normalize(vec3(-h.yz, 1)), 1. / ${INDEX});
  vec2 o = t.xy * ${INDEX};
  vec2 p = source + t.xy * (z + ${DEPTH}) / -t.z + o / sqrt(max(1. - dot(o, o), 1e-3)) * ${FLOOR};
  gl_Position = vec4(p / window, 0, 1);
}`;

// 明るさ = 水面での面積 ÷ 床での面積（平らな水面のとき 1）
const LIGHT_FRAGMENT = `${HEAD}
in vec2 source; uniform float scale; out vec4 color;
void main() {
  vec2 a = dFdx(source), b = dFdy(source);
  color = vec4(min(abs(a.x * b.y - a.y * b.x) * scale, 200.));
}`;

// 格子 1 つぶんの明るさを平均し、点を打つか（1）打たないか（0）を決める。左上が原点
const CELL_FRAGMENT = `${HEAD}
uniform sampler2D light, previous; uniform vec2 size; out vec4 color;
void main() {
  float on = texelFetch(previous, ivec2(gl_FragCoord.xy), 0).r;
  vec2 p = gl_FragCoord.xy * ${CELL}.; p.y = size.y - p.y;
  float sum = 0.;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++)
    sum += texture(light, (p + vec2(i, j) * ${CELL}. / 3.) / size).r;
  color = vec4(step(${THRESHOLD} + ${HOLD} * (1. - 2. * on), sum / 9.));
}`;

// index.js の drawCells と同じ点（半径 2.5px の輪郭の上に塗り）を、打たない所は透明にして描く
const DOT_FRAGMENT = `${HEAD}
uniform sampler2D cells; uniform vec2 size; out vec4 color;
void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  ivec2 c = ivec2(floor(p / ${CELL}.)); vec4 o = vec4(0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    ivec2 q = c + ivec2(i, j);
    if (any(lessThan(q, ivec2(0))) || texelFetch(cells, q, 0).r < .5) continue;
    float d = distance(p, (vec2(q) + .5) * ${CELL}.), r = ${CELL / 2};
    float ring = clamp(r + 1. - d, 0., 1.) * clamp(d - r + 1., 0., 1.), fill = clamp(r + .5 - d, 0., 1.);
    o = mix(o, vec4(0, 64, 64, 255) / 255., ring);
    o = mix(o, vec4(0, 32, 32, 255) / 255., fill);
  }
  color = o;
}`;

export class Caustics {
  constructor() {
    this.canvas = document.createElement("canvas");
    const gl = (this.gl = this.canvas.getContext("webgl2", {
      antialias: false,
      preserveDrawingBuffer: true,
    }));
    this.supported = Boolean(
      gl &&
      (gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float")),
    );
    if (!this.supported) return;
    this.canvas.addEventListener("webglcontextlost", () => {
      this.supported = false;
    });
    this.water = new Water();
    this.surfaceProgram = this.program(SCREEN_VERTEX, SURFACE_FRAGMENT);
    this.lightProgram = this.program(LIGHT_VERTEX, LIGHT_FRAGMENT);
    this.cellProgram = this.program(SCREEN_VERTEX, CELL_FRAGMENT);
    this.dotProgram = this.program(SCREEN_VERTEX, DOT_FRAGMENT);
    this.heightMap = this.texture(GRID, GRID, gl.R32F, gl.RED, gl.FLOAT);
    gl.blendFunc(gl.ONE, gl.ONE);
  }

  program(...sources) {
    const { gl } = this;
    const program = gl.createProgram();
    [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].forEach((type, i) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, sources[i]);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    });
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.supported = false;
    }
    return program;
  }

  texture(width, height, internal, format, type) {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      internal,
      width,
      height,
      0,
      format,
      type,
      null,
    );
    const filter = format === gl.RED ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  target(width, height) {
    const { gl } = this;
    const texture = this.texture(
      width,
      height,
      gl.RGBA16F,
      gl.RGBA,
      gl.HALF_FLOAT,
    );
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );
    return { texture, framebuffer };
  }

  resize(width, height) {
    const { gl, canvas } = this;
    if (this.light && canvas.width === width && canvas.height === height)
      return;
    canvas.width = width;
    canvas.height = height;
    if (this.light) {
      for (const { texture, framebuffer } of [
        this.light,
        this.surface,
        this.cells,
        this.previous,
      ]) {
        gl.deleteTexture(texture);
        gl.deleteFramebuffer(framebuffer);
      }
      gl.deleteBuffer(this.indices);
    }
    const rays = (this.rays = Math.max(width, height) > 1600 ? 640 : 384);
    this.light = this.target(width, height);
    this.grid = [Math.ceil(width / CELL), Math.ceil(height / CELL)];
    this.cells = this.target(...this.grid);
    this.previous = this.target(...this.grid);
    this.surface = this.target(rays + 1, rays + 1);
    const indices = new Uint32Array(rays * rays * 6);
    for (let y = 0, o = 0; y < rays; y++) {
      for (let x = 0; x < rays; x++) {
        const i = y * (rays + 1) + x;
        const j = i + rays + 1;
        indices.set([i, i + 1, j + 1, i, j + 1, j], o);
        o += 6;
      }
    }
    this.indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  }

  initialize(width, height) {
    if (!this.supported) return;
    // 画面が大きいほど波を細かくし、どの画面でも網の大きさをそろえる
    const lambda = (TANK * WAVE_PX) / Math.max(width, height, 4 * WAVE_PX);
    const k = (2 * Math.PI) / lambda;
    const curvature = (1 / FLOOR + 1 / LIGHT) / (INDEX - 1);
    this.water.initialize(lambda, (FOCUS * curvature) / k ** 2);
    // 波長 lambda の波が、画面上を毎秒 DRIFT px 進むように時間の進み方を決める
    const omega = Math.sqrt(
      (9.81 * k + 7.28e-5 * k ** 3) * Math.tanh(k * DEPTH),
    );
    const wavePx = (lambda / TANK) * (Math.max(width, height) / 0.94);
    this.speed = DRIFT / ((omega / (2 * Math.PI)) * wavePx);
  }

  next(width, height, seconds) {
    if (!this.supported) return;
    this.resize(width, height);
    this.water.next(seconds * this.speed);
    const { gl, rays } = this;
    const use = (program, framebuffer, w, h, texture) => {
      gl.useProgram(program);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(0, 0, w, h);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      return (name) => gl.getUniformLocation(program, name);
    };

    let uniform = use(
      this.surfaceProgram,
      this.surface.framebuffer,
      rays + 1,
      rays + 1,
      this.heightMap,
    );
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      GRID,
      GRID,
      gl.RED,
      gl.FLOAT,
      this.water.height,
    );
    gl.uniform1f(uniform("rays"), rays);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 床に写る水槽の内側だけを、画面いっぱいに切り取る
    const magnify = 1 + (FLOOR + DEPTH / INDEX) / LIGHT;
    const half = (TANK / 2) * magnify * 0.94;
    const long = Math.max(width, height);
    const window = [(half * width) / long, (half * height) / long];
    uniform = use(
      this.lightProgram,
      this.light.framebuffer,
      width,
      height,
      this.surface.texture,
    );
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1i(uniform("rays"), rays);
    gl.uniform2f(uniform("window"), ...window);
    gl.uniform1f(uniform("scale"), ((magnify * long) / 2 / half) ** 2);
    gl.enable(gl.BLEND);
    gl.drawElements(gl.TRIANGLES, rays * rays * 6, gl.UNSIGNED_INT, 0);
    gl.disable(gl.BLEND);

    [this.cells, this.previous] = [this.previous, this.cells];
    uniform = use(
      this.cellProgram,
      this.cells.framebuffer,
      ...this.grid,
      this.light.texture,
    );
    gl.uniform2f(uniform("size"), width, height);
    gl.uniform1i(uniform("previous"), 1);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.previous.texture);
    gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    uniform = use(this.dotProgram, null, width, height, this.cells.texture);
    gl.uniform2f(uniform("size"), width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
