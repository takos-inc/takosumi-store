/**
 * Strict, linear-time XML allowlist validator for re-hosted SVG icons.
 *
 * Accepts only well-formed XML rooted at `<svg xmlns="http://www.w3.org/2000/svg">`
 * composed exclusively of static geometric/paint SVG elements and safe
 * presentation attributes. Rejects all XML namespace prefix declarations,
 * namespace-prefixed tags or attributes, default-namespace rebinding on child
 * elements, processing instructions after the optional XML declaration,
 * DOCTYPE/ENTITY/CDATA sections, active/hyperlink/script/XHTML elements,
 * event-handler/style/href attributes, and non-fragment `url(...)` references.
 */

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const MAX_SVG_DEPTH = 64;
const MAX_SVG_ELEMENTS = 4096;

const ALLOWED_SVG_ELEMENTS = new Set<string>([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "title",
  "desc",
]);

const TEXT_CONTENT_ELEMENTS = new Set<string>(["title", "desc"]);

const ALLOWED_SVG_ATTRIBUTES = new Set<string>([
  "version",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "preserveAspectRatio",
  "overflow",
  "id",
  "class",
  "role",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "aria-hidden",
  "focusable",
  "d",
  "points",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x1",
  "y1",
  "x2",
  "y2",
  "fx",
  "fy",
  "fr",
  "pathLength",
  "transform",
  "transform-origin",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "clipPathUnits",
  "maskUnits",
  "maskContentUnits",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "color",
  "stop-color",
  "stop-opacity",
  "offset",
  "paint-order",
  "vector-effect",
  "shape-rendering",
  "color-interpolation",
  "color-interpolation-filters",
  "visibility",
  "display",
  "mix-blend-mode",
  "isolation",
  "clip-path",
  "clip-rule",
  "mask",
]);

const LOCAL_URL_ATTRIBUTES = new Set<string>([
  "fill",
  "stroke",
  "clip-path",
  "mask",
]);

const LOCAL_FRAGMENT_URL_RE = /^url\(\s*#[A-Za-z_][A-Za-z0-9_.:-]*\s*\)$/u;
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/u;
const XML_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const DISALLOWED_CONTROL_CHAR_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const UNSAFE_VALUE_RE = /(?:javascript|vbscript|data)\s*:|expression\s*\(/iu;

function isXmlWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    ch === "-" ||
    ch === "_" ||
    ch === "." ||
    ch === ":"
  );
}

function isValidXmlCodePoint(cp: number): boolean {
  if (!Number.isInteger(cp)) return false;
  if (cp === 0x9 || cp === 0xa || cp === 0xd) return true;
  if (cp >= 0x20 && cp <= 0x7e) return true;
  if (cp >= 0xa0 && cp <= 0xd7ff) return true;
  if (cp >= 0xe000 && cp <= 0xfffd) return true;
  if (cp >= 0x10000 && cp <= 0x10ffff) return true;
  return false;
}

/** Decode XML predefined and numeric character references, failing closed on any unknown entity. */
function decodeXmlEntities(raw: string): string | null {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf("&", i);
    if (amp === -1) {
      out += raw.slice(i);
      return out;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1) return null;
    const entity = raw.slice(amp + 1, semi);
    if (entity === "lt") out += "<";
    else if (entity === "gt") out += ">";
    else if (entity === "amp") out += "&";
    else if (entity === "quot") out += '"';
    else if (entity === "apos") out += "'";
    else if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const hex = entity.slice(2);
      if (!/^[0-9a-fA-F]{1,6}$/u.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (!isValidXmlCodePoint(cp)) return null;
      out += String.fromCodePoint(cp);
    } else if (entity.startsWith("#")) {
      const dec = entity.slice(1);
      if (!/^[0-9]{1,7}$/u.test(dec)) return null;
      const cp = Number.parseInt(dec, 10);
      if (!isValidXmlCodePoint(cp)) return null;
      out += String.fromCodePoint(cp);
    } else {
      return null;
    }
    i = semi + 1;
  }
  return out;
}

function validateXmlDeclaration(body: string): boolean {
  let pos = 0;
  const seen = new Set<string>();
  const skipWs = () => {
    const start = pos;
    while (pos < body.length && isXmlWhitespace(body[pos]!)) pos += 1;
    return pos > start;
  };
  while (pos < body.length) {
    const hadWs = skipWs();
    if (pos >= body.length) break;
    if (!hadWs) return false;
    const nameStart = pos;
    while (pos < body.length && isNameChar(body[pos]!)) pos += 1;
    const name = body.slice(nameStart, pos);
    if (
      (name !== "version" && name !== "encoding" && name !== "standalone") ||
      seen.has(name)
    ) {
      return false;
    }
    seen.add(name);
    skipWs();
    if (body[pos] !== "=") return false;
    pos += 1;
    skipWs();
    const quote = body[pos];
    if (quote !== '"' && quote !== "'") return false;
    pos += 1;
    const valStart = pos;
    const endQuote = body.indexOf(quote, pos);
    if (endQuote === -1) return false;
    const val = body.slice(valStart, endQuote);
    pos = endQuote + 1;
    if (name === "version" && !/^1\.[0-9]+$/u.test(val)) return false;
    if (name === "encoding" && !/^[A-Za-z][A-Za-z0-9._-]*$/u.test(val)) {
      return false;
    }
    if (name === "standalone" && val !== "yes" && val !== "no") return false;
  }
  return seen.has("version");
}

function validateAttributeValue(name: string, decoded: string): boolean {
  if (UNSAFE_VALUE_RE.test(decoded)) return false;
  if (name === "id") return SAFE_ID_RE.test(decoded);
  if (/url\s*\(/iu.test(decoded)) {
    return (
      LOCAL_URL_ATTRIBUTES.has(name) &&
      LOCAL_FRAGMENT_URL_RE.test(decoded.trim())
    );
  }
  return true;
}

export function isSafeSvg(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (DISALLOWED_CONTROL_CHAR_RE.test(text)) return false;

  let pos = 0;
  const len = text.length;
  const skipWs = () => {
    const start = pos;
    while (pos < len && isXmlWhitespace(text[pos]!)) pos += 1;
    return pos > start;
  };
  const parseComment = (): boolean => {
    if (!text.startsWith("<!--", pos)) return false;
    pos += 4;
    const end = text.indexOf("-->", pos);
    if (end === -1) return false;
    const inner = text.slice(pos, end);
    if (inner.includes("--") || inner.endsWith("-")) return false;
    pos = end + 3;
    return true;
  };

  skipWs();
  if (text.startsWith("<?xml", pos)) {
    const afterXml = text[pos + 5];
    if (!afterXml || !isXmlWhitespace(afterXml)) return false;
    const endDecl = text.indexOf("?>", pos + 5);
    if (endDecl === -1) return false;
    const body = text.slice(pos + 5, endDecl);
    if (body.includes("<") || body.includes("?")) return false;
    if (!validateXmlDeclaration(body)) return false;
    pos = endDecl + 2;
  }

  // Prolog before root element: only whitespace and comments.
  while (pos < len) {
    skipWs();
    if (text.startsWith("<!--", pos)) {
      if (!parseComment()) return false;
      continue;
    }
    break;
  }

  if (pos >= len || text[pos] !== "<") return false;

  const stack: string[] = [];
  let seenRoot = false;
  let elementCount = 0;

  while (pos < len) {
    if (text[pos] === "<") {
      if (text.startsWith("<!--", pos)) {
        if (!parseComment()) return false;
        continue;
      }
      if (text.startsWith("</", pos)) {
        pos += 2;
        const nameStart = pos;
        while (pos < len && isNameChar(text[pos]!)) pos += 1;
        const closeName = text.slice(nameStart, pos);
        if (!XML_NAME_RE.test(closeName)) return false;
        skipWs();
        if (pos >= len || text[pos] !== ">") return false;
        pos += 1;
        if (stack.length === 0 || stack.pop() !== closeName) return false;
        if (stack.length === 0) break;
        continue;
      }
      // Reject all processing instructions (<?...?>) and declarations (<!...>)
      // including <!DOCTYPE>, <!ENTITY>, <![CDATA[, <?xml-stylesheet?>.
      const nextCh = text[pos + 1];
      if (!nextCh || nextCh === "?" || nextCh === "!") return false;

      pos += 1;
      const nameStart = pos;
      while (pos < len && isNameChar(text[pos]!)) pos += 1;
      const tagName = text.slice(nameStart, pos);
      // Reject namespace prefixes (any `:`) and non-allowlisted elements.
      if (!XML_NAME_RE.test(tagName)) return false;

      const isRoot = !seenRoot;
      if (isRoot) {
        if (tagName !== "svg") return false;
        seenRoot = true;
      } else if (!ALLOWED_SVG_ELEMENTS.has(tagName)) {
        return false;
      }

      elementCount += 1;
      if (elementCount > MAX_SVG_ELEMENTS) return false;

      const seenAttrs = new Set<string>();
      let rootHasSvgXmlns = false;
      let selfClosing = false;
      let closedTag = false;

      while (pos < len) {
        const hadWs = skipWs();
        if (pos >= len) return false;
        if (text.startsWith("/>", pos)) {
          selfClosing = true;
          closedTag = true;
          pos += 2;
          break;
        }
        if (text[pos] === ">") {
          closedTag = true;
          pos += 1;
          break;
        }
        if (!hadWs) return false;

        const attrStart = pos;
        while (pos < len && isNameChar(text[pos]!)) pos += 1;
        const attrName = text.slice(attrStart, pos);
        if (!attrName || seenAttrs.has(attrName)) return false;
        seenAttrs.add(attrName);

        // Reject all namespace-prefixed attributes (xmlns:*, xlink:*, x:href, etc.).
        if (attrName.includes(":")) return false;
        if (!XML_NAME_RE.test(attrName)) return false;

        skipWs();
        if (pos >= len || text[pos] !== "=") return false;
        pos += 1;
        skipWs();
        const quote = text[pos];
        if (quote !== '"' && quote !== "'") return false;
        pos += 1;
        const valStart = pos;
        const endQuote = text.indexOf(quote, pos);
        if (endQuote === -1) return false;
        const rawValue = text.slice(valStart, endQuote);
        if (rawValue.includes("<")) return false;
        pos = endQuote + 1;

        const decodedValue = decodeXmlEntities(rawValue);
        if (decodedValue === null) return false;

        if (attrName === "xmlns") {
          // Only allow default SVG namespace on the root <svg> element.
          if (!isRoot || decodedValue !== SVG_NAMESPACE) return false;
          rootHasSvgXmlns = true;
          continue;
        }

        if (!ALLOWED_SVG_ATTRIBUTES.has(attrName)) return false;
        if (!validateAttributeValue(attrName, decodedValue)) return false;
      }

      if (!closedTag) return false;
      if (isRoot && !rootHasSvgXmlns) return false;

      if (selfClosing) {
        if (stack.length === 0) break;
      } else {
        stack.push(tagName);
        if (stack.length > MAX_SVG_DEPTH) return false;
      }
      continue;
    }

    // Text node between tags.
    if (stack.length === 0) return false;
    const nextTag = text.indexOf("<", pos);
    if (nextTag === -1) return false;
    const rawText = text.slice(pos, nextTag);
    if (rawText.includes("]]>")) return false;
    const decodedText = decodeXmlEntities(rawText);
    if (decodedText === null) return false;
    const currentElement = stack[stack.length - 1]!;
    if (
      !TEXT_CONTENT_ELEMENTS.has(currentElement) &&
      decodedText.trim() !== ""
    ) {
      return false;
    }
    pos = nextTag;
  }

  if (!seenRoot || stack.length !== 0) return false;

  // Epilog after root </svg>: only whitespace and comments.
  while (pos < len) {
    skipWs();
    if (pos >= len) break;
    if (text.startsWith("<!--", pos)) {
      if (!parseComment()) return false;
      continue;
    }
    return false;
  }

  return true;
}
