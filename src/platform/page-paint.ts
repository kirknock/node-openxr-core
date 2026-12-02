/**
 * What a page shows over its canvas: the elements in document.body other than
 * canvases, painted with Skia as a browser lays them out, for a screenshot of
 * the page (Babylon's visualization tests screenshot the page, and its
 * "Show Loading Screen" test shows the loading screen's HTML overlay).
 *
 * A subset of CSS, the one Babylon's DefaultLoadingScreen uses:
 *   - boxes: absolute/fixed position (left/top/width/height in px or % of the
 *     parent, margin-top), static children stacked from the parent's top-left;
 *     a box without a height is as tall as its static children
 *   - transform translate(x, y) (% of the box) and rotate(deg), about the
 *     transform-origin (default the centre); a running CSS animation of
 *     rotate() between @keyframes in a <style>, at the time since it started
 *   - background-color, opacity (as set: transitions end at their final value),
 *     z-index among siblings, display none, visibility hidden
 *   - <img>: its picture at width x height; an SVG drawn as vectors at that
 *     size. Without a CSS width, an SVG with only a viewBox fills the parent's
 *     width at the viewBox's aspect, as a browser sizes it
 *   - text (innerHTML, tags stripped): one line in font-size/font-family/color,
 *     aligned by text-align in its box, the line box at the box's top
 */
import { createCanvas, Image, type SKRSContext2D } from "@napi-rs/canvas";
import { svgSources, type DecodedImage } from "./image-polyfill.js";

type Node = {
  tagName?: string;
  style?: Record<string, string>;
  children?: Node[];
  innerHTML?: string;
  textContent?: string;
  decoded?: DecodedImage | null;
  naturalWidth?: number;
  naturalHeight?: number;
};

type Box = { x: number; y: number; w: number; h: number };

/** A laid-out element: its box (before transforms), rotation and children. */
type Laid = { node: Node; box: Box; rotate: number; origin: [number, number]; children: Laid[] };

/** When each animated element was first painted: an animation runs from then. */
const animationStarts = new WeakMap<Node, number>();

/** px or % of `of`; undefined when unset or auto. */
function length(value: string | undefined, of: number): number | undefined {
  if (value === undefined || value === "" || value === "auto") return undefined;
  const v = value.trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return undefined;
  return v.endsWith("%") ? (n / 100) * of : n;
}

/** Degrees of a CSS angle. */
function degrees(value: string): number {
  const n = parseFloat(value);
  if (!Number.isFinite(n)) return 0;
  return value.endsWith("rad") ? (n * 180) / Math.PI : value.endsWith("turn") ? n * 360 : n;
}

/** The SVG of a rendered image, if it is one, and its viewBox aspect (height / width). */
function svgOf(node: Node): { svg: Buffer; aspect: number | undefined; sized: boolean } | null {
  const svg = node.decoded ? svgSources.get(node.decoded) : undefined;
  if (svg === undefined) return null;
  const head = svg.subarray(0, 2048).toString("utf8");
  const root = /<svg\b[^>]*>/i.exec(head)?.[0] ?? "";
  const viewBox = /viewBox\s*=\s*["']([^"']+)["']/i.exec(root)?.[1]?.trim().split(/[\s,]+/).map(Number);
  const aspect = viewBox && viewBox.length === 4 && viewBox[2]! > 0 ? viewBox[3]! / viewBox[2]! : undefined;
  return { svg, aspect, sized: /\swidth\s*=/.test(root) && /\sheight\s*=/.test(root) };
}

/** The rules of @keyframes `name` in the page's <style>s: rotate() at 0% and 100%. */
function keyframeRotation(name: string): [number, number] | null {
  const doc = (globalThis as { document?: { head?: Node; body?: Node } }).document;
  const styles: string[] = [];
  const collect = (n: Node | undefined): void => {
    if (!n) return;
    if (String(n.tagName).toUpperCase() === "STYLE") styles.push(String(n.innerHTML ?? n.textContent ?? ""));
    for (const c of n.children ?? []) collect(c);
  };
  collect(doc?.head);
  collect(doc?.body);
  for (const css of styles) {
    const at = css.search(new RegExp(`@keyframes\\s+${name.replace(/[^\w-]/g, "")}\\s*\\{`));
    if (at === -1) continue;
    const body = css.slice(at);
    const from = /(?:0%|from)\s*\{[^}]*rotate\(([^)]+)\)/.exec(body)?.[1];
    const to = /(?:100%|to)\s*\{[^}]*rotate\(([^)]+)\)/.exec(body)?.[1];
    if (from !== undefined && to !== undefined) return [degrees(from), degrees(to)];
  }
  return null;
}

/** The rotation of a running `animation` (name duration ... linear), at now. */
function animatedRotation(node: Node, animation: string): number {
  const parts = animation.trim().split(/\s+/);
  const duration = parts.map((p) => (/^[\d.]+m?s$/.test(p) ? (p.endsWith("ms") ? parseFloat(p) / 1000 : parseFloat(p)) : NaN)).find((n) => Number.isFinite(n));
  const name = parts.find((p) => !/^[\d.]+m?s$/.test(p) && !["infinite", "linear", "ease", "ease-in", "ease-out", "ease-in-out", "normal", "alternate", "forwards", "backwards", "both"].includes(p));
  if (duration === undefined || duration <= 0 || name === undefined) return 0;
  const frames = keyframeRotation(name);
  if (frames === null) return 0;
  if (!animationStarts.has(node)) animationStarts.set(node, performance.now());
  const t = ((performance.now() - animationStarts.get(node)!) / 1000 / duration) % 1;
  return frames[0] + (frames[1] - frames[0]) * t;
}

const hidden = (node: Node): boolean => {
  const tag = String(node.tagName ?? "").toUpperCase();
  return tag === "CANVAS" || tag === "SCRIPT" || tag === "STYLE" || node.style?.display === "none" || node.style?.visibility === "hidden" || node.style === undefined;
};

/** Lays out `node` in `parent`'s box; `flowY` is where a static child starts. */
function layout(node: Node, parent: Box, flowY: number): Laid {
  const s = node.style ?? {};
  const positioned = s.position === "absolute" || s.position === "fixed";
  const isImage = String(node.tagName).toUpperCase() === "IMG";
  let w = length(s.width, parent.w);
  let h = length(s.height, parent.h);
  if (isImage) {
    const svg = svgOf(node);
    const naturalW = node.naturalWidth ?? 0;
    const naturalH = node.naturalHeight ?? 0;
    const aspect = svg && !svg.sized ? svg.aspect : naturalW > 0 ? naturalH / naturalW : undefined;
    w ??= svg && !svg.sized ? (h !== undefined && aspect ? h / aspect : parent.w) : h !== undefined && aspect ? h / aspect : naturalW;
    h ??= aspect !== undefined ? w * aspect : naturalH;
  }
  w ??= parent.w;
  const marginTop = length(s.marginTop, parent.w) ?? 0;
  const x = positioned ? parent.x + (length(s.left, parent.w) ?? 0) : parent.x;
  const y = positioned ? parent.y + (length(s.top, parent.h) ?? 0) + marginTop : flowY + marginTop;
  const box: Box = { x, y, w, h: h ?? 0 };
  // Children: static ones stack; a box without a height takes theirs.
  const children: Laid[] = [];
  let cursor = y;
  for (const child of node.children ?? []) {
    if (typeof child !== "object" || child === null || hidden(child)) continue;
    const laid = layout(child, box, cursor);
    const childPositioned = child.style?.position === "absolute" || child.style?.position === "fixed";
    if (!childPositioned) cursor = laid.box.y + laid.box.h;
    children.push(laid);
  }
  if (h === undefined) box.h = cursor - y;
  // Transforms: translate moves the box; rotate turns it about its origin.
  let rotate = 0;
  for (const [, fn, args] of (s.transform ?? "").matchAll(/(\w+)\(([^)]*)\)/g)) {
    const values = args!.split(",").map((a) => a.trim());
    if (fn === "translate" || fn === "translateX" || fn === "translateY") {
      const tx = fn === "translateY" ? 0 : (length(values[0], box.w) ?? 0);
      const ty = fn === "translateX" ? 0 : (length(fn === "translateY" ? values[0] : values[1], box.h) ?? 0);
      shift({ node, box, rotate: 0, origin: [0, 0], children }, tx, ty);
    } else if (fn === "rotate") {
      rotate += degrees(values[0] ?? "0");
    }
  }
  if (s.animation) rotate += animatedRotation(node, s.animation);
  const [ox, oy] = (s.transformOrigin ?? "50% 50%").split(/\s+/);
  const origin: [number, number] = [box.x + (length(ox, box.w) ?? box.w / 2), box.y + (length(oy, box.h) ?? box.h / 2)];
  return { node, box, rotate, origin, children };
}

function shift(laid: Laid, dx: number, dy: number): void {
  laid.box.x += dx;
  laid.box.y += dy;
  laid.origin = [laid.origin[0] + dx, laid.origin[1] + dy];
  for (const child of laid.children) shift(child, dx, dy);
}

/** The text an element shows: innerHTML without tags, or textContent. */
function textOf(node: Node): string {
  if ((node.children?.length ?? 0) > 0) return "";
  const html = node.innerHTML ?? "";
  const text = html !== "" ? html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : (node.textContent ?? "");
  return text.trim();
}

function paint(ctx: SKRSContext2D, laid: Laid): void {
  const s = laid.node.style ?? {};
  const { box } = laid;
  ctx.save();
  const opacity = s.opacity !== undefined && s.opacity !== "" ? Number(s.opacity) : 1;
  if (Number.isFinite(opacity)) ctx.globalAlpha *= Math.min(1, Math.max(0, opacity));
  if (laid.rotate !== 0) {
    ctx.translate(laid.origin[0], laid.origin[1]);
    ctx.rotate((laid.rotate * Math.PI) / 180);
    ctx.translate(-laid.origin[0], -laid.origin[1]);
  }
  if (s.backgroundColor) {
    ctx.fillStyle = s.backgroundColor;
    ctx.fillRect(box.x, box.y, box.w, box.h);
  }
  if (String(laid.node.tagName).toUpperCase() === "IMG") drawImage(ctx, laid.node, box);
  const text = textOf(laid.node);
  if (text !== "") {
    const size = s.fontSize || "16px";
    ctx.font = `${s.fontWeight ?? ""} ${size} ${s.fontFamily || "sans-serif"}`.trim();
    ctx.fillStyle = s.color || "black";
    const m = ctx.measureText(text);
    const ascent = Math.round(m.fontBoundingBoxAscent);
    const align = s.textAlign ?? "left";
    ctx.textAlign = align === "center" ? "center" : align === "right" ? "right" : "left";
    ctx.textBaseline = "alphabetic";
    const tx = align === "center" ? box.x + box.w / 2 : align === "right" ? box.x + box.w : box.x;
    ctx.fillText(text, tx, box.y + ascent);
  }
  const children = laid.children.map((c, i) => ({ c, i, z: parseInt(c.node.style?.zIndex ?? "0", 10) || 0 }));
  children.sort((a, b) => a.z - b.z || a.i - b.i);
  for (const { c } of children) paint(ctx, c);
  ctx.restore();
}

function drawImage(ctx: SKRSContext2D, node: Node, box: Box): void {
  if (!node.decoded || box.w <= 0 || box.h <= 0) return;
  const svg = svgOf(node);
  if (svg !== null) {
    // Vectors at the drawn size, as a browser draws an SVG <img>.
    const image = new Image();
    image.width = Math.max(1, Math.round(box.w));
    image.height = Math.max(1, Math.round(box.h));
    image.src = svg.svg;
    ctx.drawImage(image, box.x, box.y, box.w, box.h);
    return;
  }
  const { decoded } = node;
  const raster = createCanvas(decoded.width, decoded.height);
  const rctx = raster.getContext("2d");
  const data = rctx.createImageData(decoded.width, decoded.height);
  data.data.set(decoded.subarray(0, decoded.width * decoded.height * 4));
  rctx.putImageData(data, 0, 0);
  ctx.drawImage(raster, box.x, box.y, box.w, box.h);
}

/**
 * The page's elements over its canvas, at the page's size: RGBA rows, top
 * first, not premultiplied, transparent where nothing is painted. Null when
 * the body shows nothing but canvases.
 */
export function paintPageOverlay(width: number, height: number): Uint8Array | null {
  const body = (globalThis as { document?: { body?: Node } }).document?.body;
  const nodes = (body?.children ?? []).filter((n) => typeof n === "object" && n !== null && !hidden(n));
  if (nodes.length === 0) return null;
  const page: Box = { x: 0, y: 0, w: width, h: height };
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  let cursor = 0;
  const laid = nodes.map((node) => {
    const l = layout(node, page, cursor);
    if (!(node.style?.position === "absolute" || node.style?.position === "fixed")) cursor = l.box.y + l.box.h;
    return l;
  });
  const order = laid.map((c, i) => ({ c, i, z: parseInt(c.node.style?.zIndex ?? "0", 10) || 0 })).sort((a, b) => a.z - b.z || a.i - b.i);
  for (const { c } of order) paint(ctx, c);
  const { data } = ctx.getImageData(0, 0, width, height);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
