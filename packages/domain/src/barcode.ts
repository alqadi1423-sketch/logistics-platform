/**
 * Code 128 (subset B) barcode encoding + SVG rendering (Wave 4).
 * Dependency-free and deterministic: the same text always produces
 * the same modules, so a printed label and a later scan agree.
 *
 * Subset B covers printable ASCII (32-126): a character's code value
 * is `charCode - 32`. A symbol is Start B (104), the data values,
 * a modulo-103 checksum (start value plus each data value weighted
 * by its 1-based position), and Stop (106). Every value except Stop
 * is an 11-module pattern of alternating bar/space widths; Stop is
 * 13 modules. The width table below is the standard Code 128 table.
 */

import { ValidationError } from "./errors.ts";

/** Bar/space run widths per code value 0..106 (Stop has 7 runs). */
export const CODE128_PATTERNS: readonly string[] = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213",
  "122312", "132212", "221213", "221312", "231212", "112232", "122132",
  "122231", "113222", "123122", "123221", "223211", "221132", "221231",
  "213212", "223112", "312131", "311222", "321122", "321221", "312212",
  "322112", "322211", "212123", "212321", "232121", "111323", "131123",
  "131321", "112313", "132113", "132311", "211313", "231113", "231311",
  "112133", "112331", "132131", "113123", "113321", "133121", "313121",
  "211331", "231131", "213113", "213311", "213131", "311123", "311321",
  "331121", "312113", "312311", "332111", "314111", "221411", "431111",
  "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114",
  "413111", "241112", "134111", "111242", "121142", "121241", "114212",
  "124112", "124211", "411212", "421112", "421211", "212141", "214121",
  "412121", "111143", "111341", "131141", "114113", "114311", "411113",
  "411311", "113141", "114131", "311141", "411131", "211412", "211214",
  "211232", "2331112",
];

export const CODE128_START_B = 104;
export const CODE128_STOP = 106;
/** Labels carry an order number; longer payloads are not labels. */
export const CODE128_MAX_TEXT_LENGTH = 64;

export interface Code128Encoding {
  text: string;
  /** Code values: [Start B, ...data, checksum, Stop]. */
  values: number[];
  checksum: number;
  /** Run-width pattern per value, parallel to `values`. */
  patterns: string[];
  /** Module string: "1" = bar, "0" = space, quiet zones excluded. */
  modules: string;
}

/** Encodes printable-ASCII text as Code 128 subset B. */
export function encodeCode128B(text: string): Code128Encoding {
  if (
    typeof text !== "string" ||
    text.length === 0 ||
    text.length > CODE128_MAX_TEXT_LENGTH
  ) {
    throw new ValidationError(
      `Barcode text must be 1-${CODE128_MAX_TEXT_LENGTH} characters`,
    );
  }
  const data: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code > 126) {
      throw new ValidationError(
        "Barcode text must be printable ASCII (Code 128 subset B)",
      );
    }
    data.push(code - 32);
  }
  const checksum =
    (CODE128_START_B +
      data.reduce((sum, value, index) => sum + value * (index + 1), 0)) %
    103;
  const values = [CODE128_START_B, ...data, checksum, CODE128_STOP];
  const patterns = values.map((value) => CODE128_PATTERNS[value]);
  let modules = "";
  for (const pattern of patterns) {
    let bar = true;
    for (const run of pattern) {
      modules += (bar ? "1" : "0").repeat(Number(run));
      bar = !bar;
    }
  }
  return { text, values, checksum, patterns, modules };
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"]/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] as string,
  );
}

export interface Code128SvgOptions {
  /** Width of one module in SVG units (default 2). */
  moduleWidth?: number;
  /** Bar height in SVG units (default 64). */
  height?: number;
  /** Quiet-zone modules on each side (default 10, the spec minimum). */
  quietZoneModules?: number;
  /** Human-readable text under the bars (default true). */
  includeText?: boolean;
}

/**
 * Renders the barcode as a standalone SVG string. Bars are one path
 * of merged rectangles; the background is white and bars black so
 * the label scans when printed, independent of any page theme.
 */
export function code128Svg(
  text: string,
  options: Code128SvgOptions = {},
): string {
  const encoding = encodeCode128B(text);
  const moduleWidth = options.moduleWidth ?? 2;
  const height = options.height ?? 64;
  const quiet = options.quietZoneModules ?? 10;
  const includeText = options.includeText !== false;
  for (const [field, value] of [
    ["moduleWidth", moduleWidth],
    ["height", height],
    ["quietZoneModules", quiet],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0 || value > 1000) {
      throw new ValidationError(`${field} must be a positive number`);
    }
  }
  const textHeight = includeText ? 18 : 0;
  const width = (encoding.modules.length + quiet * 2) * moduleWidth;
  const totalHeight = height + textHeight;
  let path = "";
  let runStart: number | null = null;
  const flush = (end: number) => {
    if (runStart === null) return;
    const x = (quiet + runStart) * moduleWidth;
    const w = (end - runStart) * moduleWidth;
    path += `M${x} 0h${w}v${height}h${-w}z`;
    runStart = null;
  };
  for (let i = 0; i < encoding.modules.length; i += 1) {
    if (encoding.modules[i] === "1") {
      if (runStart === null) runStart = i;
    } else {
      flush(i);
    }
  }
  flush(encoding.modules.length);
  const label = escapeXml(text);
  const textElement = includeText
    ? `<text x="${width / 2}" y="${height + 14}" font-family="monospace" ` +
      `font-size="14" text-anchor="middle" fill="#000">${label}</text>`
    : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" ` +
    `height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}" ` +
    `role="img" aria-label="Code 128 barcode ${label}">` +
    `<rect width="${width}" height="${totalHeight}" fill="#fff"/>` +
    `<path d="${path}" fill="#000"/>${textElement}</svg>`
  );
}
