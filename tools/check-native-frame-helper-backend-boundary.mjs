#!/usr/bin/env node
// Native frame-helper backend boundary check (v0.13.0, #569).
//
// Deterministic, static source-contract checker. Requires no OpenCV, no
// native binary, no camera, and no helper process: it inspects only
// tracking_backend.h, tracking_backend.cpp, and main.cpp text and proves the
// generic FrameHelperTrackingBackend / SyntheticFrameHelperTrackingBackend
// composition boundary described in Issue #569, without ever printing file
// paths, source snippets, regex text, exception text, line numbers, or
// private helper markers.
//
// v0.16.0 Phase E / E1 also inspects captured_frame.{h,cpp},
// frame_preprocessor.{h,cpp}, and the normalizeBgr24Rows call census of the
// production sources (section G): normalization moved from track() to the
// capture-owned CapturedFramePreparer.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

// --- failure diagnostics ------------------------------------------------------
//
// Every assertion carries one static label: a stable identifier and the rule
// that must hold. A failed check prints the label of the first broken rule and
// nothing else, so its text must never come from a source file, a path, an
// environment value, or a caught error.
//
// The middle part of an identifier is the section of this file that owns the
// rule (A to F, D2, G1 to G5), or the kind of failure: SELF (a helper of this
// checker), INPUT (a source could not be read), INTERNAL (anything else).
// Identifiers are not positions. Never renumber or reuse one: a new assertion
// takes the next free number of its section.
//
// Labels are plain prose. This shape has no room for a path, source text, a
// regex, or a marker.
const LABEL_SHAPE =
  /^FHB-(?:[A-Z]\d?|SELF|INPUT|INTERNAL)-\d{3} [A-Z][A-Za-z0-9 ,-]*\.$/;
const UNEXPECTED_FAILURE =
  "FHB-INTERNAL-001 An unexpected error stopped the check.";
const ruleByIdentifier = new Map();

class CheckFailure extends Error {
  constructor(label) {
    super("boundary check failed");
    this.label = label;
  }
}

function assert(condition, label) {
  if (!LABEL_SHAPE.test(label)) {
    throw new CheckFailure("FHB-INTERNAL-002 A label is malformed.");
  }
  const [identifier] = label.split(" ", 1);
  if ((ruleByIdentifier.get(identifier) ?? label) !== label) {
    throw new CheckFailure("FHB-INTERNAL-003 Two rules share an identifier.");
  }
  ruleByIdentifier.set(identifier, label);
  if (!condition) {
    throw new CheckFailure(label);
  }
}

// The only text that a failure may add to the output.
function describeFailure(error) {
  const label =
    error instanceof CheckFailure && LABEL_SHAPE.test(error.label)
      ? error.label
      : UNEXPECTED_FAILURE;
  const [identifier] = label.split(" ", 1);
  return `[${identifier}]${label.slice(identifier.length)}`;
}

// --- bounded source input -----------------------------------------------------
function readInput(read) {
  try {
    return read();
  } catch {
    throw new CheckFailure("FHB-INPUT-001 A source could not be read.");
  }
}

function readBoundedUtf8(relativePath) {
  const buffer = readInput(() => readFileSync(join(repoRoot, relativePath)));
  if (buffer.length > MAX_SOURCE_BYTES) {
    throw new CheckFailure(
      "FHB-INPUT-002 A source exceeds the bounded read limit.",
    );
  }
  return buffer.toString("utf8");
}

// --- bounded lexical helpers -------------------------------------------------
//
// Masks // line comments, /* */ block comments, and "..."/'...' literal
// bodies with spaces (preserving length and newlines) so brace/paren
// balancing and text matching never misfire on bracket-shaped characters
// inside comments or string literals. Masked and original strings always
// stay the same length and index-aligned.
function maskCommentsAndStrings(source) {
  let out = "";
  const n = source.length;
  let i = 0;
  while (i < n) {
    const c = source[i];
    const next = i + 1 < n ? source[i + 1] : "";
    if (c === "/" && next === "/") {
      let j = i;
      while (j < n && source[j] !== "\n") j++;
      out += " ".repeat(j - i);
      i = j;
      continue;
    }
    if (c === "/" && next === "*") {
      let j = i + 2;
      while (j < n - 1 && !(source[j] === "*" && source[j + 1] === "/")) j++;
      j = Math.min(j + 2, n);
      for (let k = i; k < j; k++) out += source[k] === "\n" ? "\n" : " ";
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      while (j < n && source[j] !== quote) {
        if (source[j] === "\\") j++;
        j++;
      }
      j = Math.min(j + 1, n);
      for (let k = i; k < j; k++) out += source[k] === "\n" ? "\n" : " ";
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function findMatchingBracket(masked, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < masked.length; i++) {
    const c = masked[i];
    if (c === openChar) depth++;
    else if (c === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractClassBody(masked, original, className) {
  // "final" disambiguates the real class definition from an earlier
  // `friend class ${className};` declaration inside a different class body
  // (e.g. FrameHelperTrackingBackend's trusted-wrapper friend list): every
  // real class definition in this codebase (and the self-test sample below)
  // is declared `final`, but a friend declaration never is, so a bare
  // `class ${className}` marker would otherwise match the friend line first
  // and return the wrong class's body.
  const marker = `class ${className} final`;
  const markerIdx = masked.indexOf(marker);
  if (markerIdx === -1) return null;
  const braceIdx = masked.indexOf("{", markerIdx);
  if (braceIdx === -1) return null;
  const endIdx = findMatchingBracket(masked, braceIdx, "{", "}");
  if (endIdx === -1) return null;
  return {
    masked: masked.slice(braceIdx + 1, endIdx),
    original: original.slice(braceIdx + 1, endIdx),
  };
}

// Locates a named function/constructor's parameter-list close paren and its
// real body-opening brace. The scan between the parameter-list close paren
// and the body brace tolerates a member-initializer list that itself
// contains nested parens and brace-init expressions (e.g.
// `: diagnostics_(Type{...})`): it tracks combined paren/brace nesting depth
// and only accepts a '{' as the body brace when depth has returned to zero,
// so brace-init syntax inside the initializer list is never mistaken for
// the function body.
function locateFunctionRegions(masked, signaturePrefix) {
  const idx = masked.indexOf(signaturePrefix);
  if (idx === -1) return null;
  const parenOpenIdx = idx + signaturePrefix.length - 1;
  if (masked[parenOpenIdx] !== "(") return null;

  let paramDepth = 0;
  let parenCloseIdx = -1;
  for (let i = parenOpenIdx; i < masked.length; i++) {
    const c = masked[i];
    if (c === "(") paramDepth++;
    else if (c === ")") {
      paramDepth--;
      if (paramDepth === 0) {
        parenCloseIdx = i;
        break;
      }
    }
  }
  if (parenCloseIdx === -1) return null;

  let depth = 0;
  let braceIdx = -1;
  for (let i = parenCloseIdx + 1; i < masked.length; i++) {
    const c = masked[i];
    if (depth === 0 && c === "{") {
      braceIdx = i;
      break;
    }
    if (depth === 0 && c === ";") return null;
    if (c === "(" || c === "{") depth++;
    else if (c === ")" || c === "}") depth--;
  }
  if (braceIdx === -1) return null;

  const braceEndIdx = findMatchingBracket(masked, braceIdx, "{", "}");
  if (braceEndIdx === -1) return null;

  return { parenCloseIdx, braceIdx, braceEndIdx };
}

function extractMethodBody(masked, original, signaturePrefix) {
  const regions = locateFunctionRegions(masked, signaturePrefix);
  if (regions === null) return null;
  return {
    masked: masked.slice(regions.braceIdx + 1, regions.braceEndIdx),
    original: original.slice(regions.braceIdx + 1, regions.braceEndIdx),
  };
}

function extractInitList(masked, original, signaturePrefix) {
  const regions = locateFunctionRegions(masked, signaturePrefix);
  if (regions === null) return null;
  return {
    masked: masked.slice(regions.parenCloseIdx + 1, regions.braceIdx),
    original: original.slice(regions.parenCloseIdx + 1, regions.braceIdx),
  };
}

// v0.13.0 (#589): locates the FIRST `#ifdef ${guard} ... #endif` block within
// `masked`/`original` (guard directives are never masked -- only comments and
// string literals are). Returns the content strictly between the `#ifdef`
// line's marker and the matching `#endif`, in both masked and original form,
// so callers can both search it (masked, comment-free) and quote it
// (original). Used to prove the #589 test-only lifecycle accessors live only
// inside the existing LVK_HELPER_LIFECYCLE_TEST_SEAM guard.
function extractIfdefBlock(masked, original, guard) {
  const marker = `#ifdef ${guard}`;
  const startIdx = masked.indexOf(marker);
  if (startIdx === -1) return null;
  const endMarker = "#endif";
  const endIdx = masked.indexOf(endMarker, startIdx);
  if (endIdx === -1) return null;
  const contentStart = startIdx + marker.length;
  return {
    masked: masked.slice(contentStart, endIdx),
    original: original.slice(contentStart, endIdx),
  };
}

// v0.13.0 (#589): finds the MATCHING `#endif` for a `#if`/`#ifdef`/`#ifndef`
// directive starting at `ifDirectiveIdx`, tracking nested #if*/#endif depth
// (masked text keeps every real directive, since only comments/string
// literals are masked out, so this only ever sees genuine directives). Plain
// `masked.indexOf("#endif", ifDirectiveIdx)` -- the pre-#589 approach -- only
// finds the FIRST #endif, which is wrong once nested guards (e.g. the #589
// LVK_HELPER_LIFECYCLE_TEST_SEAM blocks inside the outer LVK_HAS_OPENCV_CAMERA
// guard) exist. "#if" is a safe common prefix for #if/#ifdef/#ifndef and is
// never a substring of "#endif" itself, so a single prefix scan finds all
// three opener forms without extra cases. Returns -1 if unbalanced.
function findMatchingEndif(masked, ifDirectiveIdx) {
  let depth = 1;
  let i = ifDirectiveIdx + 1;
  while (i < masked.length) {
    const nestedIfIdx = masked.indexOf("#if", i);
    const endIdx = masked.indexOf("#endif", i);
    if (endIdx === -1) return -1;
    if (nestedIfIdx !== -1 && nestedIfIdx < endIdx) {
      depth++;
      i = nestedIfIdx + 3;
      continue;
    }
    depth--;
    if (depth === 0) return endIdx;
    i = endIdx + 6;
  }
  return -1;
}

// The complement of extractIfdefBlock: returns `masked` with the ENTIRE first
// `#ifdef ${guard} ... #endif` span (markers included) blanked out to spaces
// of the same length, so callers can assert that a guarded-only symbol never
// appears anywhere else in the surrounding region (production-build
// isolation). A missing block is a no-op (returns `masked` unchanged) so this
// stays safe to call defensively.
function stripIfdefBlock(masked, guard) {
  const marker = `#ifdef ${guard}`;
  const startIdx = masked.indexOf(marker);
  if (startIdx === -1) return masked;
  const endMarker = "#endif";
  const endIdx = masked.indexOf(endMarker, startIdx);
  if (endIdx === -1) return masked;
  const blockEnd = endIdx + endMarker.length;
  return (
    masked.slice(0, startIdx) +
    " ".repeat(blockEnd - startIdx) +
    masked.slice(blockEnd)
  );
}

function countOccurrences(text, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) break;
    count++;
    from = idx + needle.length;
  }
  return count;
}

function normalizeWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}

// --- self-tests (in-memory synthetic strings only, no fixture files) -------
function runSelfTests() {
  const classSample = [
    "class Widget final {",
    " public:",
    "  int value() const { return inner_; }",
    " private:",
    "  int inner_ = 0;",
    "};",
    "",
    "int Widget::helper(int x) {",
    "  // a { comment with braces }",
    '  const char* s = "a { b } c";',
    "  return x + 1;",
    "}",
  ].join("\n");
  const classMasked = maskCommentsAndStrings(classSample);

  const classBody = extractClassBody(classMasked, classSample, "Widget");
  assert(
    classBody !== null,
    "FHB-SELF-001 Class body extraction must find the sample class.",
  );
  assert(
    classBody.original.includes("inner_ = 0"),
    "FHB-SELF-002 Class body extraction must keep the sample members.",
  );
  assert(
    !classBody.original.includes("Widget::helper"),
    "FHB-SELF-003 Class body extraction must stop at the closing brace.",
  );

  const methodBody = extractMethodBody(
    classMasked,
    classSample,
    "Widget::helper(",
  );
  assert(
    methodBody !== null,
    "FHB-SELF-004 Method body extraction must find the sample method.",
  );
  assert(
    methodBody.original.includes("return x + 1;"),
    "FHB-SELF-005 Method body extraction must keep the sample statement.",
  );
  assert(
    countOccurrences(methodBody.masked, "{") === 0,
    "FHB-SELF-006 Masking must hide opening braces in comments and strings.",
  );
  assert(
    countOccurrences(methodBody.masked, "}") === 0,
    "FHB-SELF-007 Masking must hide closing braces in comments and strings.",
  );

  // A constructor-style sample with a member-initializer list that itself
  // contains nested parens and brace-init syntax, proving the body-brace
  // scan is not fooled by it.
  const ctorSample = [
    "class Gadget {",
    " public:",
    "  Gadget(int x)",
    "      : value_(Compute(x)),",
    "        info_(Info{1, 2, 3}) {",
    "    consume();",
    "  }",
    " private:",
    "  int value_;",
    "  Info info_;",
    "};",
  ].join("\n");
  const ctorMasked = maskCommentsAndStrings(ctorSample);

  const ctorInit = extractInitList(ctorMasked, ctorSample, "Gadget(");
  assert(
    ctorInit !== null,
    "FHB-SELF-008 Initializer list extraction must find the constructor.",
  );
  assert(
    ctorInit.original.includes("info_(Info{1, 2, 3})"),
    "FHB-SELF-009 Initializer list extraction must keep nested braces.",
  );
  assert(
    !ctorInit.original.includes("consume()"),
    "FHB-SELF-010 Initializer list extraction must exclude the body.",
  );

  const ctorBody = extractMethodBody(ctorMasked, ctorSample, "Gadget(");
  assert(
    ctorBody !== null,
    "FHB-SELF-011 Constructor body extraction must find the constructor.",
  );
  assert(
    normalizeWhitespace(ctorBody.original) === "consume();",
    "FHB-SELF-012 Constructor body extraction must skip the initializers.",
  );

  // Duplicate-count guard semantics: non-overlapping, exact-substring scan.
  assert(
    countOccurrences("aXaXaX", "aXa") === 1,
    "FHB-SELF-013 Occurrence counting must not count overlapping matches.",
  );
  assert(
    countOccurrences("foo(); foo(); foo();", "foo()") === 3,
    "FHB-SELF-014 Occurrence counting must count every separate match.",
  );
  assert(
    countOccurrences("no match here", "zzz") === 0,
    "FHB-SELF-015 Occurrence counting must return zero without a match.",
  );

  // Models the "reject any second generic constructor declaration" guard:
  // a class body with two same-named constructor declarations must count 2,
  // not be collapsed or miscounted.
  const twoCtorSample = [
    "class Sample {",
    " private:",
    "  Sample(int x);",
    "  Sample(int x, int y);",
    "};",
  ].join("\n");
  assert(
    countOccurrences(twoCtorSample, "Sample(") === 2,
    "FHB-SELF-016 Occurrence counting must see both sample constructors.",
  );

  // #589: #ifdef ... #endif block extraction / stripping self-test.
  const ifdefSample = [
    "class Seam {",
    " public:",
    "#ifdef LVK_TEST_GUARD",
    "  int guarded() { return 1; }",
    "#endif",
    "  int visible() { return 2; }",
    "};",
  ].join("\n");
  const ifdefMasked = maskCommentsAndStrings(ifdefSample);
  const ifdefBlock = extractIfdefBlock(
    ifdefMasked,
    ifdefSample,
    "LVK_TEST_GUARD",
  );
  assert(
    ifdefBlock !== null,
    "FHB-SELF-017 Guard extraction must find the sample block.",
  );
  assert(
    ifdefBlock.original.includes("guarded()"),
    "FHB-SELF-018 Guard extraction must keep guarded code.",
  );
  assert(
    !ifdefBlock.original.includes("visible()"),
    "FHB-SELF-019 Guard extraction must exclude unguarded code.",
  );
  const strippedIfdef = stripIfdefBlock(ifdefMasked, "LVK_TEST_GUARD");
  assert(
    !strippedIfdef.includes("guarded"),
    "FHB-SELF-020 Guard stripping must remove guarded code.",
  );
  assert(
    strippedIfdef.includes("visible"),
    "FHB-SELF-021 Guard stripping must keep unguarded code.",
  );

  // #589: findMatchingEndif must skip nested #if*/#endif pairs and return the
  // OUTER matching #endif, not the first one encountered.
  const nestedGuardSample = [
    "#if OUTER",
    "before",
    "#ifdef INNER",
    "inner-only",
    "#endif",
    "after",
    "#endif",
    "outside",
  ].join("\n");
  const outerIfIdx = nestedGuardSample.indexOf("#if OUTER");
  const outerEndifIdx = findMatchingEndif(nestedGuardSample, outerIfIdx);
  assert(
    outerEndifIdx !== -1,
    "FHB-SELF-022 Nested guard matching must find a closing directive.",
  );
  assert(
    nestedGuardSample.slice(outerIfIdx, outerEndifIdx).includes("after"),
    "FHB-SELF-023 Nested guard matching must not stop at the inner guard.",
  );
  assert(
    !nestedGuardSample.slice(outerIfIdx, outerEndifIdx).includes("outside"),
    "FHB-SELF-024 Nested guard matching must stop at the outer guard.",
  );

  // Failure reports: a label is printed as it is; neither an unexpected error
  // nor an unsafe label reaches the output.
  const unexpected = describeFailure(new CheckFailure(UNEXPECTED_FAILURE));
  assert(
    describeFailure(new CheckFailure("FHB-SELF-000 Sample rule.")) ===
      "[FHB-SELF-000] Sample rule.",
    "FHB-SELF-025 A broken rule must be reported by its label.",
  );
  assert(
    describeFailure(new Error("sample/path.h:1 sample_marker")) === unexpected,
    "FHB-SELF-026 An unexpected error must be reported without its text.",
  );
  assert(
    describeFailure(new CheckFailure("FHB-SELF-000 sample/path.h:1")) ===
      unexpected,
    "FHB-SELF-027 An unsafe label must be reported without its text.",
  );
}

// --- main boundary checks -----------------------------------------------------
function main() {
  runSelfTests();

  const headerSrc = readBoundedUtf8(
    "native/tracker-core/src/tracking_backend.h",
  );
  const cppSrc = readBoundedUtf8(
    "native/tracker-core/src/tracking_backend.cpp",
  );
  const mainSrc = readBoundedUtf8("native/tracker-core/src/main.cpp");

  const headerMasked = maskCommentsAndStrings(headerSrc);
  const cppMasked = maskCommentsAndStrings(cppSrc);
  const mainMasked = maskCommentsAndStrings(mainSrc);

  // --- A. Generic ownership under the OpenCV guard --------------------------
  const guardMarker = "#if LVK_HAS_OPENCV_CAMERA";
  const guardIdx = headerMasked.indexOf(guardMarker);
  assert(
    guardIdx !== -1,
    "FHB-A-001 Backend header must have the OpenCV camera guard.",
  );
  // #589: nesting-aware -- the guarded region now legitimately contains two
  // nested `#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM` blocks (one per class), so
  // the matching #endif is no longer simply the first one encountered.
  const guardEndIdx = findMatchingEndif(headerMasked, guardIdx);
  assert(guardEndIdx !== -1, "FHB-A-002 OpenCV camera guard must be balanced.");
  const guardedHeaderMasked = headerMasked.slice(guardIdx, guardEndIdx);
  const guardedHeaderOriginal = headerSrc.slice(guardIdx, guardEndIdx);

  assert(
    guardedHeaderMasked.includes("class FrameHelperTrackingBackend"),
    "FHB-A-003 Generic backend must be declared under the camera guard.",
  );
  assert(
    guardedHeaderMasked.includes("kMaxFrameHelperBackendLabelBytes = 64"),
    "FHB-A-004 Backend label limit must be 64 bytes, in the camera guard.",
  );

  const genericClass = extractClassBody(
    guardedHeaderMasked,
    guardedHeaderOriginal,
    "FrameHelperTrackingBackend",
  );
  assert(
    genericClass !== null,
    "FHB-A-005 Generic backend must be found as a final class.",
  );

  const privateMarkerIdx = genericClass.masked.indexOf("private:");
  assert(
    privateMarkerIdx !== -1,
    "FHB-A-006 Generic backend must have a private section.",
  );
  const genericPublicMasked = genericClass.masked.slice(0, privateMarkerIdx);
  const genericPrivateMasked = genericClass.masked.slice(privateMarkerIdx);
  const genericPrivateOriginal = genericClass.original.slice(privateMarkerIdx);

  // The two explicitly trusted friend wrappers (#569 synthetic, #572
  // MediaPipe). Both are named-friend declarations, not logic, so they are
  // stripped out of the forbidden-term scan further below (section E) --
  // otherwise the MediaPipe wrapper's own name would falsely look like
  // "MediaPipe...logic entering generic mechanics" when it is really just
  // the trust boundary declaration itself.
  const trustedFriendDeclarations = [
    {
      friendDeclaration: "friend class SyntheticFrameHelperTrackingBackend;",
      declared:
        "FHB-B-001 Generic backend must befriend the synthetic wrapper.",
      scanned: "FHB-E-001 Term scan must find the synthetic friend to skip.",
    },
    {
      friendDeclaration:
        "friend class MediaPipeFaceLandmarkerHelperTrackingBackend;",
      declared:
        "FHB-B-002 Generic backend must befriend the MediaPipe wrapper.",
      scanned: "FHB-E-002 Term scan must find the MediaPipe friend to skip.",
    },
  ];

  // A. Generic public surface: only the TrackingBackend operations are
  // public. There is no public constructor of any shape -- no
  // char-array-reference literal-typed constructor, no const char*, and no
  // std::string label constructor -- so construction access, not parameter
  // typing, is what keeps the label code-owned.
  assert(
    genericPublicMasked.includes("bool start() override;"),
    "FHB-A-007 Generic backend must publicly override start.",
  );
  assert(
    genericPublicMasked.includes("void stop() override;"),
    "FHB-A-008 Generic backend must publicly override stop.",
  );
  assert(
    genericPublicMasked.includes(
      "TrackingSample track(const PreprocessedFrame& frame) override;",
    ),
    "FHB-A-009 Generic backend must publicly track a const prepared frame.",
  );
  assert(
    genericPublicMasked.includes(
      "const FaceDetectionDiagnostics& lastDetectionDiagnostics() const override;",
    ),
    "FHB-A-010 Generic backend must publicly override the diagnostics getter.",
  );
  assert(
    !genericPublicMasked.includes("FrameHelperTrackingBackend("),
    "FHB-A-011 Generic backend must have no public constructor.",
  );
  assert(
    !genericPublicMasked.includes("template <std::size_t N>"),
    "FHB-A-012 Generic backend must have no public length template.",
  );
  assert(
    !genericPublicMasked.includes("const char (&backendLabel)[N])"),
    "FHB-A-013 Generic backend must not publicly take a label array.",
  );
  assert(
    !genericPublicMasked.includes("const char*"),
    "FHB-A-014 Generic backend must not publicly use a C string.",
  );
  assert(
    !genericPublicMasked.includes("std::string"),
    "FHB-A-015 Generic backend must not publicly use an owned string.",
  );
  assert(
    !genericPublicMasked.includes("backendLabel"),
    "FHB-A-016 Generic backend must not publicly name a backend label.",
  );
  // #589: the recovery policy is private-only; the public surface never
  // names it, so no caller can select or observe it from outside this class.
  assert(
    !genericPublicMasked.includes("RecoveryPolicy"),
    "FHB-A-017 Generic backend must not publicly name a recovery policy.",
  );

  // B. Generic private construction: exactly one constructor declaration,
  // private, reachable only through the explicitly trusted friend wrappers.
  for (const { friendDeclaration, declared } of trustedFriendDeclarations) {
    assert(genericPrivateMasked.includes(friendDeclaration), declared);
  }
  assert(
    countOccurrences(genericClass.masked, "FrameHelperTrackingBackend(") === 1,
    "FHB-B-003 Generic backend must declare exactly one constructor.",
  );
  assert(
    genericPrivateMasked.includes("const char* backendLabel"),
    "FHB-B-004 Private constructor must take the label as a C string.",
  );
  assert(
    genericPrivateMasked.includes("std::size_t backendLabelBytes"),
    "FHB-B-005 Private constructor must take the label length.",
  );

  // #589: the closed, code-owned recovery policy. Declared only under
  // private:, so the public surface (checked above) can never name or select
  // it -- no string-derived, CLI-derived, config-derived, or public policy
  // selection is possible from outside this class.
  assert(
    genericPrivateMasked.includes("enum class RecoveryPolicy {"),
    "FHB-B-006 Recovery policy must be a private closed enum.",
  );
  const recoveryPolicyEnumIdx = genericPrivateMasked.indexOf(
    "enum class RecoveryPolicy {",
  );
  const recoveryPolicyBraceIdx = genericPrivateMasked.indexOf(
    "{",
    recoveryPolicyEnumIdx,
  );
  const recoveryPolicyEndIdx = findMatchingBracket(
    genericPrivateMasked,
    recoveryPolicyBraceIdx,
    "{",
    "}",
  );
  assert(
    recoveryPolicyEndIdx !== -1,
    "FHB-B-007 Recovery policy enum must be balanced.",
  );
  assert(
    normalizeWhitespace(
      genericPrivateOriginal.slice(
        recoveryPolicyBraceIdx + 1,
        recoveryPolicyEndIdx,
      ),
    ) === "Disabled, SingleAttempt,",
    "FHB-B-008 Recovery policy must have exactly the two approved values.",
  );
  assert(
    genericPrivateMasked.includes("RecoveryPolicy recoveryPolicy);"),
    "FHB-B-009 Private constructor must take the recovery policy last.",
  );

  // #589: session_ is now an owning pointer (not a value member), so the
  // single approved recovery attempt can destroy a failed generation through
  // the existing ~HelperProcessSession() and construct a fresh one from the
  // retained config. The old value-member form is explicitly rejected, not
  // merely left unchecked. retainedConfig_ must be declared before session_
  // so it is fully initialized before the initial session moves from it.
  assert(
    countOccurrences(
      genericPrivateOriginal,
      "std::unique_ptr<HelperProcessSession> session_;",
    ) === 1,
    "FHB-B-010 Generic backend must own exactly one session pointer.",
  );
  assert(
    !genericPrivateOriginal.includes("HelperProcessSession session_;"),
    "FHB-B-011 Generic backend must not hold the session by value.",
  );
  assert(
    countOccurrences(
      genericPrivateOriginal,
      "HelperSessionConfig retainedConfig_;",
    ) === 1,
    "FHB-B-012 Generic backend must retain exactly one session config.",
  );
  const retainedConfigDeclIdx = genericPrivateOriginal.indexOf(
    "HelperSessionConfig retainedConfig_;",
  );
  const sessionPtrDeclIdx = genericPrivateOriginal.indexOf(
    "std::unique_ptr<HelperProcessSession> session_;",
  );
  assert(
    retainedConfigDeclIdx !== -1 && sessionPtrDeclIdx !== -1,
    "FHB-B-013 Retained config and session must both be declared.",
  );
  assert(
    retainedConfigDeclIdx < sessionPtrDeclIdx,
    "FHB-B-014 Retained config must be declared before the session.",
  );
  const generationDeclIdx = genericPrivateMasked.indexOf(
    "std::uint32_t sessionGeneration_ = 1;",
  );
  assert(
    generationDeclIdx !== -1 && generationDeclIdx < sessionPtrDeclIdx,
    "FHB-B-015 Session generation must start at one, before the session.",
  );
  assert(
    countOccurrences(
      genericPrivateOriginal,
      "FaceDetectionDiagnostics diagnostics_;",
    ) === 1,
    "FHB-B-016 Generic backend must hold exactly one diagnostics member.",
  );
  assert(
    countOccurrences(
      genericPrivateOriginal,
      "const RecoveryPolicy recoveryPolicy_;",
    ) === 1,
    "FHB-B-017 Generic backend must hold exactly one const recovery policy.",
  );
  assert(
    countOccurrences(genericPrivateOriginal, "int recoveryBudget_;") === 1,
    "FHB-B-018 Generic backend must hold exactly one recovery budget.",
  );

  assert(
    !genericClass.masked.includes("std::string"),
    "FHB-B-019 Generic backend must not name an owned string.",
  );
  assert(
    countOccurrences(genericClass.original, "HelperTrackingResult") === 0,
    "FHB-B-020 Generic backend must not name the tracking result type.",
  );
  assert(
    countOccurrences(genericClass.original, "HelperTrackOutcome") === 0,
    "FHB-B-021 Generic backend must not name the track outcome type.",
  );

  // --- B/E. Safe label handling + boundary isolation (cpp) -------------------
  const anonNamespaceIdx = cppMasked.indexOf("namespace {");
  assert(
    anonNamespaceIdx !== -1,
    "FHB-B-022 Backend source must have an anonymous namespace.",
  );
  const anonBraceIdx = cppMasked.indexOf("{", anonNamespaceIdx);
  const anonEndIdx = findMatchingBracket(cppMasked, anonBraceIdx, "{", "}");
  assert(anonEndIdx !== -1, "FHB-B-023 Anonymous namespace must be balanced.");
  const anonNamespace = {
    masked: cppMasked.slice(anonBraceIdx + 1, anonEndIdx),
    original: cppSrc.slice(anonBraceIdx + 1, anonEndIdx),
  };

  assert(
    anonNamespace.masked.includes("isValidFrameHelperBackendLabel"),
    "FHB-B-024 Label validator must be in the anonymous namespace.",
  );
  assert(
    anonNamespace.masked.includes("len == 0"),
    "FHB-B-025 Label validator must reject an empty label.",
  );
  assert(
    anonNamespace.masked.includes("len > kMaxFrameHelperBackendLabelBytes"),
    "FHB-B-026 Label validator must enforce the label length limit.",
  );
  assert(
    anonNamespace.original.includes("c >= 'a' && c <= 'z'"),
    "FHB-B-027 Label validator must check for lowercase letters.",
  );
  assert(
    anonNamespace.original.includes("c >= '0' && c <= '9'"),
    "FHB-B-028 Label validator must check for digits.",
  );
  assert(
    anonNamespace.original.includes("c == '-'"),
    "FHB-B-029 Label validator must check for hyphens.",
  );
  assert(
    countOccurrences(anonNamespace.original, '"frame-helper"') === 1,
    "FHB-B-030 Fallback label must be defined exactly once.",
  );
  assert(
    !anonNamespace.masked.includes("cerr"),
    "FHB-B-031 Anonymous namespace must not write to standard error.",
  );
  assert(
    !anonNamespace.masked.includes("cout"),
    "FHB-B-032 Anonymous namespace must not write to standard output.",
  );

  // The generic constructor's function body is trivially empty ("{}"); the
  // label validation and diagnostics construction happen in its
  // member-initializer list instead.
  const ctorInitList = extractInitList(
    cppMasked,
    cppSrc,
    "FrameHelperTrackingBackend::FrameHelperTrackingBackend(",
  );
  assert(
    ctorInitList !== null,
    "FHB-B-033 Generic constructor initializer list must be found.",
  );
  assert(
    ctorInitList.masked.includes(
      "isValidFrameHelperBackendLabel(backendLabel, backendLabelBytes)",
    ),
    "FHB-B-034 Generic constructor must validate the label and its length.",
  );
  assert(
    !ctorInitList.masked.includes("cerr"),
    "FHB-B-035 Generic constructor must not write to standard error.",
  );

  // #589: exact ownership/recovery-state initialization -- retainedConfig_
  // copies `config` (still intact at this point in the init list) before
  // session_ moves from it; recoveryBudget_ is the finite, closed-form budget
  // (exactly 1 for SingleAttempt, exactly 0 otherwise -- never a raw literal,
  // a caller-supplied count, or any other derivation).
  assert(
    ctorInitList.masked.includes("retainedConfig_(config)"),
    "FHB-B-036 Generic constructor must copy the config it retains.",
  );
  assert(
    ctorInitList.masked.includes(
      "session_(std::make_unique<HelperProcessSession>(std::move(config), sessionGeneration_))",
    ),
    "FHB-B-037 Generic constructor must create the session from the config.",
  );
  assert(
    ctorInitList.masked.includes("recoveryPolicy_(recoveryPolicy)"),
    "FHB-B-038 Generic constructor must store the given recovery policy.",
  );
  assert(
    normalizeWhitespace(ctorInitList.original).includes(
      "recoveryBudget_( recoveryPolicy == RecoveryPolicy::SingleAttempt ? 1 : 0)",
    ),
    "FHB-B-039 Recovery budget must be one for single attempt, else zero.",
  );

  const startBody = extractMethodBody(
    cppMasked,
    cppSrc,
    "FrameHelperTrackingBackend::start(",
  );
  const stopBody = extractMethodBody(
    cppMasked,
    cppSrc,
    "FrameHelperTrackingBackend::stop(",
  );
  const trackBody = extractMethodBody(
    cppMasked,
    cppSrc,
    "FrameHelperTrackingBackend::track(",
  );
  const lastDiagBody = extractMethodBody(
    cppMasked,
    cppSrc,
    "FrameHelperTrackingBackend::lastDetectionDiagnostics(",
  );
  const recoverBody = extractMethodBody(
    cppMasked,
    cppSrc,
    "FrameHelperTrackingBackend::maybeRecoverAfterResultTimeout(",
  );
  assert(startBody !== null, "FHB-B-040 Generic start body must be found.");
  assert(stopBody !== null, "FHB-B-041 Generic stop body must be found.");
  assert(trackBody !== null, "FHB-B-042 Generic track body must be found.");
  assert(
    lastDiagBody !== null,
    "FHB-B-043 Generic diagnostics getter body must be found.",
  );
  assert(
    recoverBody !== null,
    "FHB-B-044 Generic recovery body must be found.",
  );

  // #589: session_ is a pointer now -- every owner-boundary entry point uses
  // the approved `session_->` call shape (never the old value-member `.`
  // shape) and is null-safe / fail-closed.
  assert(
    startBody.masked.includes("session_->start()"),
    "FHB-B-045 Generic start must start the owned session.",
  );
  assert(
    !startBody.masked.includes("session_.start()"),
    "FHB-B-046 Generic start must not use the session by value.",
  );
  assert(
    startBody.masked.includes("if (!session_) {"),
    "FHB-B-047 Generic start must handle a missing session.",
  );
  assert(
    stopBody.masked.includes("session_->stop()"),
    "FHB-B-048 Generic stop must stop the owned session.",
  );
  assert(
    !stopBody.masked.includes("session_.stop()"),
    "FHB-B-049 Generic stop must not use the session by value.",
  );
  assert(
    stopBody.masked.includes("session_->shutdownDiagnostic()"),
    "FHB-B-050 Generic stop must read the shutdown diagnostic.",
  );
  assert(
    stopBody.masked.includes("if (!session_) {"),
    "FHB-B-051 Generic stop must handle a missing session.",
  );
  assert(
    lastDiagBody.masked.includes("diagnostics_"),
    "FHB-B-052 Generic diagnostics getter must use the held diagnostics.",
  );

  // #589: exact recovery boundary -- the single evaluation point relies on
  // the closed policy, the finite budget, the per-generation #587
  // disposition, and the exact ResultTimeout terminal state; then tears down
  // through the existing owning-pointer reset and reconstructs from the
  // retained config, re-arming only via the existing arming helper.
  assert(
    recoverBody.masked.includes("RecoveryPolicy::SingleAttempt"),
    "FHB-B-053 Recovery must check for the single attempt policy.",
  );
  assert(
    recoverBody.masked.includes("recoveryBudget_"),
    "FHB-B-054 Recovery must use the recovery budget.",
  );
  assert(
    recoverBody.masked.includes(
      "HelperTerminalDiagnosticDisposition::Reported",
    ),
    "FHB-B-055 Recovery must check for a reported terminal diagnostic.",
  );
  assert(
    recoverBody.masked.includes("HelperSessionState::Failed"),
    "FHB-B-056 Recovery must check for a failed session.",
  );
  assert(
    recoverBody.masked.includes("HelperDiagnosticCategory::ResultTimeout"),
    "FHB-B-057 Recovery must check for a result timeout.",
  );
  assert(
    recoverBody.masked.includes("session_.reset()"),
    "FHB-B-058 Recovery must destroy the failed session.",
  );
  assert(
    recoverBody.masked.includes(
      "HelperTerminalDiagnosticDisposition::SuppressedUntilStarted",
    ),
    "FHB-B-059 Recovery must suppress diagnostics until the new start.",
  );
  assert(
    recoverBody.masked.includes(
      "std::make_unique<HelperProcessSession>(retainedConfig_, sessionGeneration_)",
    ),
    "FHB-B-060 Recovery must build the session from the retained config.",
  );
  assert(
    recoverBody.masked.includes("armHelperSessionTerminalDiagnostic("),
    "FHB-B-061 Recovery must rearm the terminal diagnostic.",
  );

  // --- C. One implementation source within track() ---------------------------
  //
  // v0.16.0 Phase E / E1: normalization moved out of track() to the
  // capture-owned preparation boundary (section G below). track() must
  // consume only the immutable prepared frame, read-only, with no mutable
  // image fallback and no normalization of its own.
  assert(
    countOccurrences(trackBody.masked, "normalizeBgr24Rows(") === 0,
    "FHB-C-001 Generic track must not normalize frames.",
  );
  assert(
    !trackBody.masked.includes("payload"),
    "FHB-C-002 Generic track must not use a payload buffer.",
  );
  assert(
    !trackBody.masked.includes(".image"),
    "FHB-C-003 Generic track must not read the mutable image.",
  );
  assert(
    !trackBody.masked.includes("cv::"),
    "FHB-C-004 Generic track must not use OpenCV types.",
  );
  assert(
    !trackBody.masked.includes("CV_8U"),
    "FHB-C-005 Generic track must not use OpenCV pixel formats.",
  );
  assert(
    !trackBody.masked.includes(".step"),
    "FHB-C-006 Generic track must not read an image stride.",
  );
  assert(
    countOccurrences(
      trackBody.masked,
      "const CapturedFrame* const capturedFrame = frame.capturedFrame.get();",
    ) === 1,
    "FHB-C-007 Generic track must borrow the captured frame as const, once.",
  );
  assert(
    countOccurrences(trackBody.masked, "frame.capturedFrame") === 1,
    "FHB-C-008 Generic track must access the captured frame exactly once.",
  );
  // Borrow only: no FrameRef copy, move, or reset inside track().
  assert(
    !trackBody.masked.includes("FrameRef"),
    "FHB-C-009 Generic track must not copy the frame reference.",
  );
  assert(
    !trackBody.masked.includes("shared_ptr"),
    "FHB-C-010 Generic track must not share frame ownership.",
  );
  assert(
    !trackBody.masked.includes("std::move("),
    "FHB-C-011 Generic track must not move a value.",
  );
  assert(
    countOccurrences(trackBody.masked, "capturedFrame != nullptr") === 1,
    "FHB-C-012 Generic track must check once for a missing frame.",
  );
  assert(
    normalizeWhitespace(trackBody.masked).includes(
      "const FramePixelView pixelView{ capturedFrame->pixels(), capturedFrame->width(), capturedFrame->height()};",
    ),
    "FHB-C-013 Pixel view must come only from the captured frame.",
  );
  assert(
    countOccurrences(trackBody.masked, "pixelView") === 2,
    "FHB-C-014 Pixel view must be used only for the frame exchange.",
  );
  assert(
    countOccurrences(
      trackBody.masked,
      "session_->trackWithFrame(frameTimestampMs, pixelView)",
    ) === 1,
    "FHB-C-015 Frame exchange must pass the timestamp and pixel view once.",
  );
  assert(
    countOccurrences(trackBody.masked, "session_->trackWithFrame(") === 1,
    "FHB-C-016 Generic track must have exactly one frame exchange.",
  );
  assert(
    !trackBody.masked.includes("session_.trackWithFrame("),
    "FHB-C-017 Frame exchange must not use the session by value.",
  );
  // The prepared frame's legacy timestamp and dimensions must agree with this
  // call's metadata before anything is dispatched.
  assert(
    trackBody.masked.includes(
      "capturedFrame->legacyTimestampMs() == frameTimestampMs",
    ),
    "FHB-C-018 Generic track must match the captured frame timestamp.",
  );
  assert(
    trackBody.masked.includes(
      "capturedFrame->width() == static_cast<std::uint32_t>(frame.width)",
    ),
    "FHB-C-019 Generic track must match the captured frame width.",
  );
  assert(
    trackBody.masked.includes(
      "capturedFrame->height() == static_cast<std::uint32_t>(frame.height)",
    ),
    "FHB-C-020 Generic track must match the captured frame height.",
  );
  assert(
    countOccurrences(trackBody.masked, "if (validFrame) {") === 1,
    "FHB-C-021 Generic track must gate on the validity check exactly once.",
  );
  // #589: the recovery attempt adds exactly one more safe-fallback return
  // (the null-session fail-closed path), so the existing two-mapping-call
  // count becomes three -- still the ONLY three mapping call sites, and the
  // "lost" fallback construction now appears twice (once for the null-session
  // path, once for the existing outcome.ok==false path).
  assert(
    countOccurrences(
      trackBody.masked,
      "createTrackingSampleFromHelperResult(",
    ) === 3,
    "FHB-C-022 Generic track must map exactly three helper results.",
  );
  // E1: the in-backend payload buffer is gone (see the payload/normalize
  // absence checks above).
  assert(
    trackBody.masked.includes("HelperTrackOutcome outcome;"),
    "FHB-C-023 Generic track must declare the expected helper outcome local.",
  );
  assert(
    countOccurrences(trackBody.masked, "HelperTrackingResult lost;") === 2,
    "FHB-C-024 Generic track must declare exactly two lost fallbacks.",
  );
  assert(
    countOccurrences(
      trackBody.masked,
      "lost.timestampMs = frameTimestampMs;",
    ) === 2,
    "FHB-C-025 Both lost fallbacks must use the frame timestamp.",
  );
  assert(
    countOccurrences(
      trackBody.masked,
      "lost.status = HelperTrackingStatus::Lost;",
    ) === 2,
    "FHB-C-026 Both lost fallbacks must have the lost status.",
  );
  assert(
    !trackBody.masked.includes("for ("),
    "FHB-C-027 Generic track must not contain a for loop.",
  );
  assert(
    !trackBody.masked.includes("for("),
    "FHB-C-028 Generic track must not contain an unspaced for loop.",
  );
  assert(
    !trackBody.masked.includes("while ("),
    "FHB-C-029 Generic track must not contain a while loop.",
  );
  assert(
    !trackBody.masked.includes("while("),
    "FHB-C-030 Generic track must not contain an unspaced while loop.",
  );
  assert(
    !trackBody.masked.includes("static "),
    "FHB-C-031 Generic track must not keep static state.",
  );

  // #589: the single recovery evaluation happens exactly once, strictly
  // before the null-session fail-closed check and before any prepared-frame
  // access or exchange -- so the rest of the method only ever observes a
  // post-recovery session (a fresh replacement, or fail-closed null), never a
  // stale pre-recovery one. E1: it also precedes the prepared-frame check, so
  // a missing prepared frame can never skip recovery.
  assert(
    countOccurrences(trackBody.masked, "maybeRecoverAfterResultTimeout()") ===
      1,
    "FHB-C-032 Generic track must evaluate recovery exactly once.",
  );
  const recoverCallIdx = trackBody.masked.indexOf(
    "maybeRecoverAfterResultTimeout();",
  );
  const nullSessionCheckIdx = trackBody.masked.indexOf("if (!session_) {");
  const preparedFrameAccessIdx = trackBody.masked.indexOf(
    "frame.capturedFrame",
  );
  const frameExchangeCallIdx = trackBody.masked.indexOf(
    "session_->trackWithFrame(",
  );
  assert(
    recoverCallIdx !== -1,
    "FHB-C-033 Recovery call must be found in generic track.",
  );
  assert(
    nullSessionCheckIdx !== -1,
    "FHB-C-034 Missing session check must be found in generic track.",
  );
  assert(
    preparedFrameAccessIdx !== -1,
    "FHB-C-035 Captured frame access must be found in generic track.",
  );
  assert(
    frameExchangeCallIdx !== -1,
    "FHB-C-036 Frame exchange must be found in generic track.",
  );
  assert(
    recoverCallIdx < nullSessionCheckIdx,
    "FHB-C-037 Recovery must precede the missing session check.",
  );
  assert(
    recoverCallIdx < preparedFrameAccessIdx,
    "FHB-C-038 Recovery must precede captured frame access.",
  );
  assert(
    nullSessionCheckIdx < preparedFrameAccessIdx,
    "FHB-C-039 Missing session check must precede captured frame access.",
  );
  assert(
    preparedFrameAccessIdx < frameExchangeCallIdx,
    "FHB-C-040 Captured frame access must precede the frame exchange.",
  );
  // No early return between recovery and the prepared-frame check other than
  // the existing null-session fail-closed path.
  assert(
    countOccurrences(
      trackBody.masked.slice(recoverCallIdx, preparedFrameAccessIdx),
      "return",
    ) === 1,
    "FHB-C-041 Only a missing session may return before frame access.",
  );

  // Whole-file uniqueness: the frame-transport call is specific to this path
  // (distinct from the result-only session_.track() used elsewhere), so a
  // file-wide count of 1 proves no second call site exists anywhere. The old
  // value-member call shape must never reappear anywhere in the file. E1: the
  // backend translation unit never normalizes and never touches a cv::Mat.
  assert(
    countOccurrences(cppMasked, "normalizeBgr24Rows(") === 0,
    "FHB-C-042 Backend source must not normalize frames.",
  );
  assert(
    !cppMasked.includes("opencv2"),
    "FHB-C-043 Backend source must not include OpenCV.",
  );
  assert(
    !cppMasked.includes("cv::"),
    "FHB-C-044 Backend source must not use OpenCV types.",
  );
  assert(
    !cppMasked.includes(".image"),
    "FHB-C-045 Backend source must not read the mutable image.",
  );
  assert(
    countOccurrences(cppMasked, "session_->trackWithFrame(") === 1,
    "FHB-C-046 Backend source must have exactly one frame exchange.",
  );
  assert(
    countOccurrences(cppMasked, "session_.trackWithFrame(") === 0,
    "FHB-C-047 Backend source must not exchange frames by session value.",
  );
  // The generic backend keeps no frame state: no FrameRef, CapturedFrame,
  // pixel view, or payload member can outlive track().
  assert(
    !genericClass.masked.includes("FrameRef"),
    "FHB-C-048 Generic backend must not keep a frame reference.",
  );
  assert(
    !genericClass.masked.includes("CapturedFrame"),
    "FHB-C-049 Generic backend must not keep a captured frame.",
  );
  assert(
    !genericClass.masked.includes("FramePixelView"),
    "FHB-C-050 Generic backend must not keep a pixel view.",
  );
  assert(
    !genericClass.masked.includes("std::vector"),
    "FHB-C-051 Generic backend must not keep a payload buffer.",
  );
  assert(
    !genericClass.masked.includes("cv::"),
    "FHB-C-052 Generic backend must not keep OpenCV types.",
  );

  // --- D. Thin compatibility wrapper ------------------------------------------
  const wrapperClass = extractClassBody(
    headerMasked,
    headerSrc,
    "SyntheticFrameHelperTrackingBackend",
  );
  assert(
    wrapperClass !== null,
    "FHB-D-001 Synthetic wrapper must be found as a final class.",
  );
  assert(
    countOccurrences(
      wrapperClass.original,
      "FrameHelperTrackingBackend backend_;",
    ) === 1,
    "FHB-D-002 Synthetic wrapper must hold exactly one generic backend.",
  );
  assert(
    countOccurrences(wrapperClass.original, "HelperProcessSession") === 0,
    "FHB-D-003 Synthetic wrapper must not name the helper session.",
  );
  assert(
    countOccurrences(
      wrapperClass.original,
      "FaceDetectionDiagnostics diagnostics_;",
    ) === 0,
    "FHB-D-004 Synthetic wrapper must not hold its own diagnostics.",
  );
  assert(
    countOccurrences(wrapperClass.original, "HelperTrackingResult") === 0,
    "FHB-D-005 Synthetic wrapper must not name the tracking result type.",
  );
  assert(
    countOccurrences(wrapperClass.original, "HelperTrackOutcome") === 0,
    "FHB-D-006 Synthetic wrapper must not name the track outcome type.",
  );
  assert(
    wrapperClass.masked.includes(
      "explicit SyntheticFrameHelperTrackingBackend(HelperSessionConfig config);",
    ),
    "FHB-D-007 Synthetic wrapper must have an explicit config constructor.",
  );

  // C. Wrapper construction: the trusted wrapper invokes the private
  // pointer+length constructor directly with one fixed code-owned literal
  // and its compile-time sizeof-derived length -- never strlen, a runtime
  // variable, or a two-argument call.
  const wrapperCtorInit = extractInitList(
    cppMasked,
    cppSrc,
    "SyntheticFrameHelperTrackingBackend::SyntheticFrameHelperTrackingBackend(",
  );
  assert(
    wrapperCtorInit !== null,
    "FHB-D-008 Synthetic wrapper initializer list must be found.",
  );
  assert(
    wrapperCtorInit.masked.includes("backend_("),
    "FHB-D-009 Synthetic wrapper must construct the generic backend.",
  );
  assert(
    wrapperCtorInit.masked.includes("std::move(config)"),
    "FHB-D-010 Synthetic wrapper must move its config into the backend.",
  );
  assert(
    countOccurrences(wrapperCtorInit.original, '"synthetic-frame-helper"') ===
      2,
    "FHB-D-011 Synthetic wrapper must use its fixed label exactly twice.",
  );
  assert(
    normalizeWhitespace(wrapperCtorInit.original).includes(
      'sizeof("synthetic-frame-helper") - 1',
    ),
    "FHB-D-012 Synthetic wrapper must size its label at compile time.",
  );
  // #589: the synthetic frame-helper route stays Disabled -- a fixed,
  // code-owned literal, never a variable, config field, or CLI-derived value.
  assert(
    countOccurrences(
      wrapperCtorInit.original,
      "FrameHelperTrackingBackend::RecoveryPolicy::Disabled",
    ) === 1,
    "FHB-D-013 Synthetic wrapper must disable recovery exactly once.",
  );
  assert(
    !wrapperCtorInit.original.includes("RecoveryPolicy::SingleAttempt"),
    "FHB-D-014 Synthetic wrapper must not select single attempt recovery.",
  );
  assert(
    countOccurrences(wrapperCtorInit.masked, ",") === 3,
    "FHB-D-015 Synthetic wrapper must pass exactly four arguments.",
  );
  assert(
    !wrapperCtorInit.masked.includes("strlen("),
    "FHB-D-016 Synthetic wrapper must not measure its label at run time.",
  );
  assert(
    !wrapperCtorInit.masked.includes("std::string("),
    "FHB-D-017 Synthetic wrapper must not build an owned string.",
  );

  const wrapperStart = extractMethodBody(
    cppMasked,
    cppSrc,
    "SyntheticFrameHelperTrackingBackend::start(",
  );
  const wrapperStop = extractMethodBody(
    cppMasked,
    cppSrc,
    "SyntheticFrameHelperTrackingBackend::stop(",
  );
  const wrapperTrack = extractMethodBody(
    cppMasked,
    cppSrc,
    "SyntheticFrameHelperTrackingBackend::track(",
  );
  const wrapperLastDiag = extractMethodBody(
    cppMasked,
    cppSrc,
    "SyntheticFrameHelperTrackingBackend::lastDetectionDiagnostics(",
  );
  assert(
    wrapperStart !== null,
    "FHB-D-018 Synthetic wrapper start body must be found.",
  );
  assert(
    wrapperStop !== null,
    "FHB-D-019 Synthetic wrapper stop body must be found.",
  );
  assert(
    wrapperTrack !== null,
    "FHB-D-020 Synthetic wrapper track body must be found.",
  );
  assert(
    wrapperLastDiag !== null,
    "FHB-D-021 Synthetic wrapper diagnostics getter body must be found.",
  );

  assert(
    normalizeWhitespace(wrapperStart.masked) === "return backend_.start();",
    "FHB-D-022 Synthetic wrapper start must only forward to the backend.",
  );
  assert(
    normalizeWhitespace(wrapperStop.masked) === "backend_.stop();",
    "FHB-D-023 Synthetic wrapper stop must only forward to the backend.",
  );
  assert(
    normalizeWhitespace(wrapperTrack.masked) ===
      "return backend_.track(frame);",
    "FHB-D-024 Synthetic wrapper track must only forward to the backend.",
  );
  assert(
    normalizeWhitespace(wrapperLastDiag.masked) ===
      "return backend_.lastDetectionDiagnostics();",
    "FHB-D-025 Synthetic wrapper diagnostics getter must only forward.",
  );

  // --- D2. Second thin trusted wrapper (#572 MediaPipe) -----------------------
  const mediaPipeWrapperClass = extractClassBody(
    headerMasked,
    headerSrc,
    "MediaPipeFaceLandmarkerHelperTrackingBackend",
  );
  assert(
    mediaPipeWrapperClass !== null,
    "FHB-D2-001 MediaPipe wrapper must be found as a final class.",
  );
  assert(
    countOccurrences(
      mediaPipeWrapperClass.original,
      "FrameHelperTrackingBackend backend_;",
    ) === 1,
    "FHB-D2-002 MediaPipe wrapper must hold exactly one generic backend.",
  );
  assert(
    countOccurrences(mediaPipeWrapperClass.original, "HelperProcessSession") ===
      0,
    "FHB-D2-003 MediaPipe wrapper must not name the helper session.",
  );
  assert(
    countOccurrences(
      mediaPipeWrapperClass.original,
      "FaceDetectionDiagnostics diagnostics_;",
    ) === 0,
    "FHB-D2-004 MediaPipe wrapper must not hold its own diagnostics.",
  );
  assert(
    countOccurrences(mediaPipeWrapperClass.original, "HelperTrackingResult") ===
      0,
    "FHB-D2-005 MediaPipe wrapper must not name the tracking result type.",
  );
  assert(
    countOccurrences(mediaPipeWrapperClass.original, "HelperTrackOutcome") ===
      0,
    "FHB-D2-006 MediaPipe wrapper must not name the track outcome type.",
  );
  assert(
    mediaPipeWrapperClass.masked.includes(
      "explicit MediaPipeFaceLandmarkerHelperTrackingBackend(HelperSessionConfig config);",
    ),
    "FHB-D2-007 MediaPipe wrapper must have an explicit config constructor.",
  );

  // C2. MediaPipe wrapper construction: the trusted wrapper invokes the
  // private pointer+length constructor directly with one fixed code-owned
  // literal and its compile-time sizeof-derived length -- never strlen, a
  // runtime variable, or a two-argument call.
  const mediaPipeWrapperCtorInit = extractInitList(
    cppMasked,
    cppSrc,
    "MediaPipeFaceLandmarkerHelperTrackingBackend::" +
      "MediaPipeFaceLandmarkerHelperTrackingBackend(",
  );
  assert(
    mediaPipeWrapperCtorInit !== null,
    "FHB-D2-008 MediaPipe wrapper initializer list must be found.",
  );
  assert(
    mediaPipeWrapperCtorInit.masked.includes("backend_("),
    "FHB-D2-009 MediaPipe wrapper must construct the generic backend.",
  );
  assert(
    mediaPipeWrapperCtorInit.masked.includes("std::move(config)"),
    "FHB-D2-010 MediaPipe wrapper must move its config into the backend.",
  );
  assert(
    countOccurrences(
      mediaPipeWrapperCtorInit.original,
      '"mediapipe-face-landmarker"',
    ) === 2,
    "FHB-D2-011 MediaPipe wrapper must use its fixed label exactly twice.",
  );
  assert(
    normalizeWhitespace(mediaPipeWrapperCtorInit.original).includes(
      'sizeof("mediapipe-face-landmarker") - 1',
    ),
    "FHB-D2-012 MediaPipe wrapper must size its label at compile time.",
  );
  // #589: the MediaPipe route is the sole approved SingleAttempt opt-in -- a
  // fixed, code-owned literal, never a variable, config field, or CLI-derived
  // value.
  assert(
    countOccurrences(
      mediaPipeWrapperCtorInit.original,
      "FrameHelperTrackingBackend::RecoveryPolicy::SingleAttempt",
    ) === 1,
    "FHB-D2-013 MediaPipe wrapper must select single attempt recovery once.",
  );
  assert(
    !mediaPipeWrapperCtorInit.original.includes("RecoveryPolicy::Disabled"),
    "FHB-D2-014 MediaPipe wrapper must not disable recovery.",
  );
  assert(
    countOccurrences(mediaPipeWrapperCtorInit.masked, ",") === 3,
    "FHB-D2-015 MediaPipe wrapper must pass exactly four arguments.",
  );
  assert(
    !mediaPipeWrapperCtorInit.masked.includes("strlen("),
    "FHB-D2-016 MediaPipe wrapper must not measure its label at run time.",
  );
  assert(
    !mediaPipeWrapperCtorInit.masked.includes("std::string("),
    "FHB-D2-017 MediaPipe wrapper must not build an owned string.",
  );

  const mediaPipeWrapperStart = extractMethodBody(
    cppMasked,
    cppSrc,
    "MediaPipeFaceLandmarkerHelperTrackingBackend::start(",
  );
  const mediaPipeWrapperStop = extractMethodBody(
    cppMasked,
    cppSrc,
    "MediaPipeFaceLandmarkerHelperTrackingBackend::stop(",
  );
  const mediaPipeWrapperTrack = extractMethodBody(
    cppMasked,
    cppSrc,
    "MediaPipeFaceLandmarkerHelperTrackingBackend::track(",
  );
  const mediaPipeWrapperLastDiag = extractMethodBody(
    cppMasked,
    cppSrc,
    "MediaPipeFaceLandmarkerHelperTrackingBackend::lastDetectionDiagnostics(",
  );
  assert(
    mediaPipeWrapperStart !== null,
    "FHB-D2-018 MediaPipe wrapper start body must be found.",
  );
  assert(
    mediaPipeWrapperStop !== null,
    "FHB-D2-019 MediaPipe wrapper stop body must be found.",
  );
  assert(
    mediaPipeWrapperTrack !== null,
    "FHB-D2-020 MediaPipe wrapper track body must be found.",
  );
  assert(
    mediaPipeWrapperLastDiag !== null,
    "FHB-D2-021 MediaPipe wrapper diagnostics getter body must be found.",
  );

  assert(
    normalizeWhitespace(mediaPipeWrapperStart.masked) ===
      "return backend_.start();",
    "FHB-D2-022 MediaPipe wrapper start must only forward to the backend.",
  );
  assert(
    normalizeWhitespace(mediaPipeWrapperStop.masked) === "backend_.stop();",
    "FHB-D2-023 MediaPipe wrapper stop must only forward to the backend.",
  );
  assert(
    normalizeWhitespace(mediaPipeWrapperTrack.masked) ===
      "return backend_.track(frame);",
    "FHB-D2-024 MediaPipe wrapper track must only forward to the backend.",
  );
  assert(
    normalizeWhitespace(mediaPipeWrapperLastDiag.masked) ===
      "return backend_.lastDetectionDiagnostics();",
    "FHB-D2-025 MediaPipe wrapper diagnostics getter must only forward.",
  );

  // --- F. Test-only lifecycle observability surface (#589) -------------------
  //
  // The bounded-recovery smoke needs to observe generation cleanup and the
  // remaining recovery budget without a new HelperProcessSession seam. Both
  // accessors are permitted ONLY inside the existing
  // LVK_HELPER_LIFECYCLE_TEST_SEAM guard (defined solely on the recovery smoke
  // target, never on lvk-tracker-core) and must expose no raw pid/HANDLE/
  // path/frame/diagnostic detail -- only a bool and the remaining int budget.
  const LIFECYCLE_TEST_SEAM_GUARD = "LVK_HELPER_LIFECYCLE_TEST_SEAM";

  const genericSeamBlock = extractIfdefBlock(
    genericClass.masked,
    genericClass.original,
    LIFECYCLE_TEST_SEAM_GUARD,
  );
  assert(
    genericSeamBlock !== null,
    "FHB-F-001 Generic test seam must be inside the lifecycle test guard.",
  );
  assert(
    genericSeamBlock.masked.includes("testOnlyDirectlyOwnsChild"),
    "FHB-F-002 Generic test seam must report direct child ownership.",
  );
  assert(
    genericSeamBlock.masked.includes("testOnlyRemainingRecoveryBudget"),
    "FHB-F-003 Generic test seam must report the remaining budget.",
  );

  const mediaPipeSeamBlock = extractIfdefBlock(
    mediaPipeWrapperClass.masked,
    mediaPipeWrapperClass.original,
    LIFECYCLE_TEST_SEAM_GUARD,
  );
  assert(
    mediaPipeSeamBlock !== null,
    "FHB-F-004 MediaPipe test seam must be inside the lifecycle test guard.",
  );
  assert(
    mediaPipeSeamBlock.masked.includes("testOnlyDirectlyOwnsChild"),
    "FHB-F-005 MediaPipe test seam must report direct child ownership.",
  );
  assert(
    mediaPipeSeamBlock.masked.includes("testOnlyRemainingRecoveryBudget"),
    "FHB-F-006 MediaPipe test seam must report the remaining budget.",
  );

  // Masked (comment-free) code-only scan: the accessor bodies themselves must
  // never touch a raw handle/pid/path/frame/diagnostic value. (The doc
  // comments above them legitimately DISCLAIM exposing those things in
  // English prose -- using the masked text, not the original, keeps that
  // prose from ever being able to trip this check.)
  const seamForbiddenTerms = [
    [
      "pid",
      "FHB-F-007 Generic test seam must not expose a process id.",
      "FHB-F-012 MediaPipe test seam must not expose a process id.",
    ],
    [
      "handle",
      "FHB-F-008 Generic test seam must not expose a handle.",
      "FHB-F-013 MediaPipe test seam must not expose a handle.",
    ],
    [
      "path",
      "FHB-F-009 Generic test seam must not expose a path.",
      "FHB-F-014 MediaPipe test seam must not expose a path.",
    ],
    [
      "frame",
      "FHB-F-010 Generic test seam must not expose frame data.",
      "FHB-F-015 MediaPipe test seam must not expose frame data.",
    ],
    [
      "diag",
      "FHB-F-011 Generic test seam must not expose a diagnostic.",
      "FHB-F-016 MediaPipe test seam must not expose a diagnostic.",
    ],
  ];
  const seamBlocks = [genericSeamBlock, mediaPipeSeamBlock];
  for (const [blockIndex, block] of seamBlocks.entries()) {
    const lowerCode = block.masked.toLowerCase();
    for (const [term, ...labels] of seamForbiddenTerms) {
      assert(!lowerCode.includes(term), labels[blockIndex]);
    }
  }

  // Production-build isolation: outside the guarded block, neither class ever
  // names the test-only accessors, and the .cpp translation unit (always
  // compiled into lvk-tracker-core) never references them either.
  assert(
    !stripIfdefBlock(genericClass.masked, LIFECYCLE_TEST_SEAM_GUARD).includes(
      "testOnly",
    ),
    "FHB-F-017 Generic backend must keep test accessors inside the guard.",
  );
  assert(
    !stripIfdefBlock(
      mediaPipeWrapperClass.masked,
      LIFECYCLE_TEST_SEAM_GUARD,
    ).includes("testOnly"),
    "FHB-F-018 MediaPipe wrapper must keep test accessors inside the guard.",
  );
  assert(
    !cppMasked.includes("testOnly"),
    "FHB-F-019 Backend source must not name test accessors.",
  );

  // --- E. Boundary isolation ---------------------------------------------------
  //
  // The generic class body legitimately names its trusted friend wrappers by
  // class name (including "MediaPipeFaceLandmarkerHelperTrackingBackend",
  // which itself starts with "MediaPipe"). That is a construction-trust
  // declaration, not MediaPipe/Python/path/CLI logic entering generic frame
  // mechanics, so the two friend declarations are stripped out of the region
  // before the forbidden-term scan below -- every other occurrence of a
  // forbidden term anywhere else in the generic class/cpp regions still
  // fails this check.
  let genericClassMaskedForTermScan = genericClass.masked;
  for (const { friendDeclaration, scanned } of trustedFriendDeclarations) {
    assert(genericClassMaskedForTermScan.includes(friendDeclaration), scanned);
    genericClassMaskedForTermScan = genericClassMaskedForTermScan.replace(
      friendDeclaration,
      " ".repeat(friendDeclaration.length),
    );
  }

  const genericRegionLower = [
    genericClassMaskedForTermScan,
    anonNamespace.masked,
    ctorInitList.masked,
    startBody.masked,
    stopBody.masked,
    trackBody.masked,
    lastDiagBody.masked,
    recoverBody.masked,
  ]
    .join(" ")
    .toLowerCase();
  const forbiddenTerms = [
    ["mediapipe", "FHB-E-003 Generic code must not mention MediaPipe."],
    ["python", "FHB-E-004 Generic code must not mention Python."],
    ["model", "FHB-E-005 Generic code must not mention a model."],
    ["script", "FHB-E-006 Generic code must not mention a script."],
    ["argv", "FHB-E-007 Generic code must not mention program arguments."],
    [
      "helper-executable",
      "FHB-E-008 Generic code must not mention the helper option.",
    ],
    [
      "lvk_frame_pipe_handle",
      "FHB-E-009 Generic code must not mention the frame pipe marker.",
    ],
  ];
  for (const [term, label] of forbiddenTerms) {
    assert(!genericRegionLower.includes(term), label);
  }

  const genericNameCount = countOccurrences(
    mainMasked,
    "FrameHelperTrackingBackend",
  );
  const syntheticNameCount = countOccurrences(
    mainMasked,
    "SyntheticFrameHelperTrackingBackend",
  );
  const mediaPipeWrapperNameCount = countOccurrences(
    mainMasked,
    "MediaPipeFaceLandmarkerHelperTrackingBackend",
  );
  // The generic name only ever appears as a suffix of one of the two trusted
  // wrapper names in main.cpp -- it proves main.cpp never names the generic
  // FrameHelperTrackingBackend bare. MediaPipeFaceLandmarkerHelperTrackingBackend
  // does not contain "FrameHelperTrackingBackend" as a substring, so it is
  // verified independently below instead of folding into this equality.
  assert(
    genericNameCount === syntheticNameCount,
    "FHB-E-010 Main must not name the generic backend directly.",
  );
  assert(
    syntheticNameCount >= 1,
    "FHB-E-011 Main must use the synthetic wrapper.",
  );
  assert(
    mediaPipeWrapperNameCount >= 1,
    "FHB-E-012 Main must use the MediaPipe wrapper.",
  );
  assert(
    mainMasked.includes(
      "make_unique<lvk::tracker::SyntheticFrameHelperTrackingBackend>",
    ),
    "FHB-E-013 Main must construct the synthetic wrapper as unique.",
  );
  assert(
    mainMasked.includes(
      "make_unique<lvk::tracker::MediaPipeFaceLandmarkerHelperTrackingBackend>",
    ),
    "FHB-E-014 Main must construct the MediaPipe wrapper as unique.",
  );
  // Main composition: the MediaPipe wrapper is only ever constructed from
  // the sole #570 factory's successful result, moved in -- never a
  // default-constructed or ad hoc HelperSessionConfig.
  assert(
    mainMasked.includes("createMediaPipeHelperRouteConfig("),
    "FHB-E-015 Main must call the MediaPipe route config factory.",
  );
  assert(
    normalizeWhitespace(mainSrc).includes(
      "std::make_unique<lvk::tracker::MediaPipeFaceLandmarkerHelperTrackingBackend>( std::move(*mediaPipeHelperRouteConfig));",
    ),
    "FHB-E-016 Main must move the factory config into the MediaPipe wrapper.",
  );

  checkCaptureOwnedPreparationBoundary(mainSrc, mainMasked);
}

// --- G. Capture-owned preparation boundary (v0.16.0 Phase E / E1) -----------
//
// The frame-helper routes normalize each captured image exactly once, at the
// capture-owned CapturedFramePreparer, into an immutable CapturedFrame shared
// read-only through FrameRef; the source cv::Mat is released before
// publication; and main.cpp selects this path only from the existing
// --tracking-backend value.
function checkCaptureOwnedPreparationBoundary(mainSrc, mainMasked) {
  const srcRelative = "native/tracker-core/src";
  const read = (name) => {
    const original = readBoundedUtf8(`${srcRelative}/${name}`);
    return { original, masked: maskCommentsAndStrings(original) };
  };
  const capturedHeader = read("captured_frame.h");
  const capturedCpp = read("captured_frame.cpp");
  const preprocHeader = read("frame_preprocessor.h");
  const preprocCpp = read("frame_preprocessor.cpp");

  // G1. Census: exactly one production normalization call in the codebase,
  // inside createCapturedFrame(). helper_frame_packet.{h,cpp} only declare and
  // define it; smoke sources are excluded (they exercise it directly).
  const expectedNormalizeCounts = new Map([
    [
      "helper_frame_packet.h",
      [1, "FHB-G1-002 Packet header must name the normalizer exactly once."],
    ],
    [
      "helper_frame_packet.cpp",
      [1, "FHB-G1-003 Packet source must name the normalizer exactly once."],
    ],
    [
      "captured_frame.cpp",
      [1, "FHB-G1-004 Captured frame source must normalize exactly once."],
    ],
  ]);
  const unexpectedNormalize = [
    0,
    "FHB-G1-005 No other production source may name the normalizer.",
  ];
  const sourceNames = readInput(() =>
    readdirSync(join(repoRoot, srcRelative)),
  ).filter((name) => /\.(?:h|cpp)$/.test(name) && !/_smoke\.cpp$/.test(name));
  assert(
    sourceNames.includes("captured_frame.cpp"),
    "FHB-G1-001 Source census must include the captured frame source.",
  );
  for (const name of sourceNames) {
    const masked = maskCommentsAndStrings(
      readBoundedUtf8(`${srcRelative}/${name}`),
    );
    const [expectedCount, label] =
      expectedNormalizeCounts.get(name) ?? unexpectedNormalize;
    assert(
      countOccurrences(masked, "normalizeBgr24Rows(") === expectedCount,
      label,
    );
  }

  const createBody = extractMethodBody(
    capturedCpp.masked,
    capturedCpp.original,
    "CapturedFrameResult createCapturedFrame(",
  );
  assert(
    createBody !== null,
    "FHB-G1-006 Captured frame factory body must be found.",
  );
  assert(
    countOccurrences(createBody.masked, "normalizeBgr24Rows(") === 1,
    "FHB-G1-007 Captured frame factory must normalize exactly once.",
  );
  const normalizeIdx = createBody.masked.indexOf("normalizeBgr24Rows(");
  // Every validation runs before the normalizer is reached (and therefore
  // before narrowing, allocation, or pixel access).
  for (const [check, label] of [
    [
      "identity.captureSeq == 0",
      "FHB-G1-008 Capture sequence check must precede normalization.",
    ],
    [
      "source.data == nullptr",
      "FHB-G1-009 Missing data check must precede normalization.",
    ],
    [
      "source.width > kFramePacketMaxWidth",
      "FHB-G1-010 Width limit check must precede normalization.",
    ],
    [
      "source.height > kFramePacketMaxHeight",
      "FHB-G1-011 Height limit check must precede normalization.",
    ],
    [
      "static_cast<std::uint64_t>(source.rowStrideBytes) < packedRowBytes",
      "FHB-G1-012 Short stride check must precede normalization.",
    ],
    [
      "std::numeric_limits<std::uint32_t>::max()",
      "FHB-G1-013 Stride range check must precede normalization.",
    ],
    [
      "packedPayloadBytes > kFramePacketMaxPayloadBytes",
      "FHB-G1-014 Payload limit check must precede normalization.",
    ],
  ]) {
    const idx = createBody.masked.indexOf(check);
    assert(idx !== -1 && idx < normalizeIdx, label);
  }
  // Fresh storage, moved (never copied) into exactly one immutable frame; no
  // reusable static storage or pool.
  assert(
    createBody.masked.includes("std::vector<std::uint8_t> payload;"),
    "FHB-G1-015 Captured frame factory must use fresh payload storage.",
  );
  assert(
    countOccurrences(createBody.masked, "new CapturedFrame(") === 1,
    "FHB-G1-016 Captured frame factory must create exactly one frame.",
  );
  assert(
    normalizeWhitespace(createBody.masked).includes(
      "new CapturedFrame(identity, source.width, source.height, std::move(payload))",
    ),
    "FHB-G1-017 Captured frame factory must move the payload into the frame.",
  );
  assert(
    !createBody.masked.includes("static "),
    "FHB-G1-018 Captured frame factory must not use static storage.",
  );
  assert(
    !capturedCpp.masked.includes("opencv2"),
    "FHB-G1-019 Captured frame source must not include OpenCV.",
  );
  assert(
    !capturedCpp.masked.includes("cv::"),
    "FHB-G1-020 Captured frame source must not use OpenCV types.",
  );

  // G2. CapturedFrame: pure, immutable, read-only, no cv::Mat.
  assert(
    !capturedHeader.masked.includes("opencv2"),
    "FHB-G2-001 Captured frame header must not include OpenCV.",
  );
  assert(
    !capturedHeader.masked.includes("cv::"),
    "FHB-G2-002 Captured frame header must not use OpenCV types.",
  );
  assert(
    !capturedHeader.masked.includes("Mat"),
    "FHB-G2-003 Captured frame header must not name an image matrix.",
  );
  assert(
    capturedHeader.masked.includes(
      "using FrameRef = std::shared_ptr<const CapturedFrame>;",
    ),
    "FHB-G2-004 Frame reference must be a shared pointer to a const frame.",
  );
  const frameClass = extractClassBody(
    capturedHeader.masked,
    capturedHeader.original,
    "CapturedFrame",
  );
  assert(
    frameClass !== null,
    "FHB-G2-005 Captured frame must be found as a final class.",
  );
  for (const [deleted, label] of [
    [
      "CapturedFrame(const CapturedFrame&) = delete;",
      "FHB-G2-006 Captured frame copy construction must be deleted.",
    ],
    [
      "CapturedFrame& operator=(const CapturedFrame&) = delete;",
      "FHB-G2-007 Captured frame copy assignment must be deleted.",
    ],
    [
      "CapturedFrame(CapturedFrame&&) = delete;",
      "FHB-G2-008 Captured frame move construction must be deleted.",
    ],
    [
      "CapturedFrame& operator=(CapturedFrame&&) = delete;",
      "FHB-G2-009 Captured frame move assignment must be deleted.",
    ],
  ]) {
    assert(frameClass.masked.includes(deleted), label);
  }
  const framePrivateIdx = frameClass.masked.indexOf("private:");
  assert(
    framePrivateIdx !== -1,
    "FHB-G2-010 Captured frame must have a private section.",
  );
  const framePublic = frameClass.masked.slice(0, framePrivateIdx);
  const framePrivate = frameClass.masked.slice(framePrivateIdx);
  // Only the two deleted constructors are public; the real one is private
  // and reachable only through createCapturedFrame().
  assert(
    (framePublic.match(/(?<!~)CapturedFrame\(/g) ?? []).length === 2,
    "FHB-G2-011 Captured frame must publish only two deleted constructors.",
  );
  assert(
    framePrivate.includes("friend CapturedFrameResult createCapturedFrame("),
    "FHB-G2-012 Captured frame factory must be a private friend.",
  );
  assert(
    normalizeWhitespace(framePrivate).includes(
      "std::vector<std::uint8_t>&& payload) noexcept;",
    ),
    "FHB-G2-013 Captured frame must take its payload by move, no throw.",
  );
  for (const [member, label] of [
    [
      "const CaptureIdentity identity_;",
      "FHB-G2-014 Captured frame must hold one const identity.",
    ],
    [
      "const std::uint32_t width_;",
      "FHB-G2-015 Captured frame must hold one const width.",
    ],
    [
      "const std::uint32_t height_;",
      "FHB-G2-016 Captured frame must hold one const height.",
    ],
    [
      "const std::vector<std::uint8_t> payload_;",
      "FHB-G2-017 Captured frame must hold one const payload.",
    ],
  ]) {
    assert(countOccurrences(framePrivate, member) === 1, label);
  }
  assert(
    !frameClass.masked.includes("mutable"),
    "FHB-G2-018 Captured frame must not have mutable members.",
  );
  assert(
    !frameClass.masked.includes("FrameRef"),
    "FHB-G2-019 Captured frame must not hold a frame reference.",
  );
  assert(
    !frameClass.masked.includes("shared_ptr"),
    "FHB-G2-020 Captured frame must not share ownership.",
  );
  // No writable pixel access: every std::uint8_t pointer is const.
  assert(
    !frameClass.masked
      .split("const std::uint8_t*")
      .join(" ")
      .includes("std::uint8_t*"),
    "FHB-G2-021 Captured frame must not expose writable pixels.",
  );
  assert(
    normalizeWhitespace(framePublic).includes(
      "const std::uint8_t* pixels() const noexcept { return payload_.data(); }",
    ),
    "FHB-G2-022 Captured frame must read pixels through a const accessor.",
  );

  // G3. PreprocessedFrame carries the FrameRef; the preparer holds no frame.
  const opencvImageGuard = "#if LVK_HAS_OPENCV_IMAGE";
  const preprocStructIdx = preprocHeader.masked.indexOf(
    "struct PreprocessedFrame {",
  );
  assert(
    preprocStructIdx !== -1,
    "FHB-G3-001 Prepared frame struct must be found.",
  );
  const preprocStructEnd = findMatchingBracket(
    preprocHeader.masked,
    preprocHeader.masked.indexOf("{", preprocStructIdx),
    "{",
    "}",
  );
  const preprocStruct = preprocHeader.masked.slice(
    preprocStructIdx,
    preprocStructEnd,
  );
  assert(
    countOccurrences(preprocStruct, "FrameRef capturedFrame;") === 1,
    "FHB-G3-002 Prepared frame must hold exactly one frame reference.",
  );
  assert(
    preprocStruct.indexOf(opencvImageGuard) <
      preprocStruct.indexOf("FrameRef capturedFrame;"),
    "FHB-G3-003 Prepared frame reference must follow the image guard.",
  );
  const preparerClass = extractClassBody(
    preprocHeader.masked,
    preprocHeader.original,
    "CapturedFramePreparer",
  );
  assert(
    preparerClass !== null,
    "FHB-G3-004 Frame preparer must be found as a final class.",
  );
  assert(
    preprocHeader.masked.lastIndexOf(
      opencvImageGuard,
      preprocHeader.masked.indexOf("class CapturedFramePreparer final"),
    ) > preprocStructEnd,
    "FHB-G3-005 Frame preparer must be under its own image guard.",
  );
  assert(
    !preparerClass.masked.includes("FrameRef"),
    "FHB-G3-006 Frame preparer must not keep a frame reference.",
  );
  assert(
    !preparerClass.masked.includes("cv::"),
    "FHB-G3-007 Frame preparer must not keep OpenCV types.",
  );
  // Its only state is the capture sequence and the last status.
  const preparerPrivate = preparerClass.masked.slice(
    preparerClass.masked.lastIndexOf("private:"),
  );
  assert(
    normalizeWhitespace(preparerPrivate) ===
      "private: CaptureSequence captureSequence_; CapturedFrameStatus lastStatus_ = CapturedFrameStatus::MissingIdentity;",
    "FHB-G3-008 Frame preparer must keep only its sequence and last status.",
  );
  assert(
    normalizeWhitespace(preparerClass.masked).includes(
      "PreprocessedFrame prepare( CameraFrame& capturedFrame, std::chrono::steady_clock::time_point captureReadDoneAt);",
    ),
    "FHB-G3-009 Frame preparer must take the frame and its read time.",
  );

  // G4. prepare(): identity first, single release, release before
  // publication, metadata-only prepared frame, one exit.
  const prepareBody = extractMethodBody(
    preprocCpp.masked,
    preprocCpp.original,
    "PreprocessedFrame CapturedFramePreparer::prepare(",
  );
  assert(prepareBody !== null, "FHB-G4-001 Prepare body must be found.");
  const pb = prepareBody.masked;
  assert(
    countOccurrences(pb, "captureSequence_.next(") === 1,
    "FHB-G4-002 Prepare must take exactly one capture sequence number.",
  );
  assert(
    pb.includes(
      "identity.captureReadDoneNs = steadyClockNanoseconds(captureReadDoneAt);",
    ),
    "FHB-G4-003 Prepare must record the read completion time.",
  );
  assert(
    pb.includes("identity.legacyTimestampMs = capturedFrame.timestampMs;"),
    "FHB-G4-004 Prepare must keep the legacy timestamp.",
  );
  assert(
    countOccurrences(pb, "createFromCapturedImage(") === 1,
    "FHB-G4-005 Prepare must create the captured frame exactly once.",
  );
  assert(
    countOccurrences(pb, "capturedFrame.image.release();") === 1,
    "FHB-G4-006 Prepare must release the source image exactly once.",
  );
  assert(
    countOccurrences(
      pb,
      "prepared.capturedFrame = std::move(result.frame);",
    ) === 1,
    "FHB-G4-007 Prepare must publish the captured frame by move, once.",
  );
  assert(
    countOccurrences(pb, "prepared.capturedFrame") === 1,
    "FHB-G4-008 Prepare must publish the captured frame in one place only.",
  );
  const nextIdx = pb.indexOf("captureSequence_.next(");
  const createIdx = pb.indexOf("createFromCapturedImage(");
  const releaseIdx = pb.indexOf("capturedFrame.image.release();");
  const publishIdx = pb.indexOf("prepared.capturedFrame = ");
  assert(
    nextIdx < createIdx && createIdx < releaseIdx && releaseIdx < publishIdx,
    "FHB-G4-009 Prepare must number, create, release, then publish.",
  );
  assert(
    !pb.includes("prepared.image"),
    "FHB-G4-010 Prepare must not publish a processed image.",
  );
  assert(
    !pb.includes("prepared.cameraFrame.image"),
    "FHB-G4-011 Prepare must not publish the source image.",
  );
  assert(
    !pb.includes("prepared.cameraFrame ="),
    "FHB-G4-012 Prepare must not copy the whole camera frame.",
  );
  assert(
    !pb.includes("normalizeBgr24Rows("),
    "FHB-G4-013 Prepare must not call the normalizer directly.",
  );
  assert(
    countOccurrences(pb, "return") === 1,
    "FHB-G4-014 Prepare must have exactly one return.",
  );
  assert(
    pb.trimEnd().endsWith("return prepared;"),
    "FHB-G4-015 Prepare must end by returning the prepared frame.",
  );

  const adapterBody = extractMethodBody(
    preprocCpp.masked,
    preprocCpp.original,
    "CapturedFrameResult createFromCapturedImage(",
  );
  assert(adapterBody !== null, "FHB-G4-016 Image adapter body must be found.");
  for (const [check, label] of [
    [
      "image.empty()",
      "FHB-G4-017 Empty image check must precede frame creation.",
    ],
    [
      "image.dims != 2",
      "FHB-G4-018 Dimension count check must precede frame creation.",
    ],
    [
      "image.type() != CV_8UC3",
      "FHB-G4-019 Pixel format check must precede frame creation.",
    ],
    [
      "image.cols != capturedFrame.width",
      "FHB-G4-020 Width match check must precede frame creation.",
    ],
    [
      "image.rows != capturedFrame.height",
      "FHB-G4-021 Height match check must precede frame creation.",
    ],
  ]) {
    const idx = adapterBody.masked.indexOf(check);
    assert(
      idx !== -1 && idx < adapterBody.masked.indexOf("createCapturedFrame("),
      label,
    );
  }
  assert(
    adapterBody.masked.includes("source.rowStrideBytes = image.step[0];"),
    "FHB-G4-022 Image adapter must take the row stride from the image.",
  );
  assert(
    !adapterBody.masked.includes("static_cast<std::uint32_t>(image.step"),
    "FHB-G4-023 Image adapter must not narrow the row stride.",
  );
  assert(
    countOccurrences(preprocCpp.masked, "createCapturedFrame(") === 1,
    "FHB-G4-024 Preprocessor must create captured frames in one place only.",
  );

  // G5. main.cpp: preparation is selected only by the existing backend value,
  // runs once per successful read after the read-completion time, and its
  // result is local to one loop iteration.
  const mainFlat = normalizeWhitespace(mainMasked);
  // Code shape on the masked text (a commented-out copy cannot satisfy it),
  // then the two exact route names on the original text.
  assert(
    countOccurrences(
      mainFlat,
      "const bool frameHelperRoute = options.trackingBackendName == || options.trackingBackendName == ;",
    ) === 1,
    "FHB-G5-001 Main must select the frame helper route by two names.",
  );
  assert(
    normalizeWhitespace(mainSrc).includes(
      'const bool frameHelperRoute = options.trackingBackendName == "synthetic-frame-helper" || options.trackingBackendName == "mediapipe-face-landmarker";',
    ),
    "FHB-G5-002 Main must compare the two approved route names.",
  );
  assert(
    countOccurrences(
      mainMasked,
      "lvk::tracker::CapturedFramePreparer capturedFramePreparer;",
    ) === 1,
    "FHB-G5-003 Main must create exactly one frame preparer.",
  );
  assert(
    countOccurrences(
      mainFlat,
      "const auto preprocessedFrame = frameHelperRoute ? capturedFramePreparer.prepare(cameraFrame, captureStoppedAt) : framePreprocessor.process(cameraFrame);",
    ) === 1,
    "FHB-G5-004 Main must prepare frames only on the frame helper route.",
  );
  assert(
    countOccurrences(mainMasked, "capturedFramePreparer.prepare(") === 1,
    "FHB-G5-005 Main must prepare frames in one place only.",
  );
  assert(
    !mainMasked.includes(".capturedFrame"),
    "FHB-G5-006 Main must not access the captured frame.",
  );
  const loopIdx = mainMasked.indexOf("for (long long frameIndex = 0;");
  assert(loopIdx !== -1, "FHB-G5-007 Main frame loop must be found.");
  const loopBodyOpen = mainMasked.indexOf("{", loopIdx);
  const loopBodyClose = findMatchingBracket(mainMasked, loopBodyOpen, "{", "}");
  assert(loopBodyClose !== -1, "FHB-G5-008 Main frame loop must be balanced.");
  const nextFrameIdx = mainMasked.indexOf(
    "cameraSource->nextFrame(cameraFrame)",
    loopBodyOpen,
  );
  const readDoneIdx = mainMasked.indexOf(
    "const auto captureStoppedAt = std::chrono::steady_clock::now();",
    loopBodyOpen,
  );
  const prepareIdx = mainMasked.indexOf("capturedFramePreparer.prepare(");
  const trackIdx = mainMasked.indexOf(
    "trackingBackend->track(preprocessedFrame)",
  );
  assert(
    loopBodyOpen < nextFrameIdx &&
      nextFrameIdx < readDoneIdx &&
      readDoneIdx < prepareIdx &&
      prepareIdx < trackIdx &&
      trackIdx < loopBodyClose,
    "FHB-G5-009 Main must read, time, prepare, then track in the loop.",
  );
  // Every preprocessedFrame declaration is inside the loop body.
  let declIdx = mainMasked.indexOf("const auto preprocessedFrame");
  let declCount = 0;
  while (declIdx !== -1) {
    assert(
      declIdx > loopBodyOpen && declIdx < loopBodyClose,
      "FHB-G5-010 Every prepared frame must be declared inside the loop.",
    );
    declCount++;
    declIdx = mainMasked.indexOf("const auto preprocessedFrame", declIdx + 1);
  }
  assert(
    declCount === 2,
    "FHB-G5-011 Main must declare exactly two prepared frames.",
  );
}

try {
  main();
  process.stdout.write("Native frame-helper backend boundary check passed.\n");
  process.exit(0);
} catch (error) {
  process.stderr.write(
    `Native frame-helper backend boundary check failed.\n${describeFailure(error)}\n`,
  );
  process.exit(1);
}
