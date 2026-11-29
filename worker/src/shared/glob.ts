// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of CloudForge and is licensed under GNU AGPLv3 with Additional Terms (see LICENSE and LICENSE-ADDITIONAL_TERMS-zh-CN.md; ref: LICENSE-ADDITIONAL_TERMS-en.md).

// Linear-time NFA glob matcher: avoids `RegExp` compilation errors on characters like `+` or
// reversed character ranges like `[z-a]` and avoids catastrophic backtracking on nested `**/`
// segments.

type AtomStep =
  | { kind: 'literal'; ch: string }
  | { kind: 'anyNonSlash' }
  | {
      kind: 'charClass';
      negate: boolean;
      chars: Set<number>;
      ranges: Array<[number, number]>;
    };

type GlobStep =
  | AtomStep
  | { kind: 'plus'; inner: AtomStep }
  | { kind: 'star' }
  | { kind: 'globstar' }
  | { kind: 'globstarSlash' };

export interface GlobOptions {
  // Whether `?` matches any single non-`/` character (default: true).
  questionMark?: boolean;
  // Whether `[...]` is parsed as a character class (default: false).
  characterClasses?: boolean;
  // Whether `+` repeats the preceding character/class one or more times (default: false).
  plusQuantifier?: boolean;
  // Only treat `**/` as zero-or-more path segments when preceded by `/` or start of pattern
  // (default: false).
  segmentBoundaryGlobstar?: boolean;
  // Prepends `(?:.*/)?` before the pattern (used for unanchored `.gitignore` rules).
  unanchoredPrefix?: boolean;
  // Appends `/.*` after the pattern (used for directory-only `.gitignore` rules).
  directoryOnlySuffix?: boolean;
  // Matches either the full path or a `/` directory prefix (`(?:/.*)?`).
  matchSubtree?: boolean;
}

function parseCharClass(body: string): GlobStep {
  const chars = Array.from(body);
  const charSet = new Set<number>();
  const ranges: Array<[number, number]> = [];
  if (chars.length === 0) {
    return { kind: 'charClass', negate: false, chars: charSet, ranges };
  }

  let negate = false;
  let idx = 0;
  if (chars.length > 1 && (chars[0] === '!' || chars[0] === '^')) {
    negate = true;
    idx = 1;
  }

  while (idx < chars.length) {
    if (idx + 2 < chars.length && chars[idx + 1] === '-') {
      const start = chars[idx].codePointAt(0)!;
      const end = chars[idx + 2].codePointAt(0)!;
      if (start > end) {
        return {
          kind: 'charClass',
          negate: false,
          chars: new Set(),
          ranges: [],
        };
      }
      ranges.push([start, end]);
      idx += 3;
    } else {
      charSet.add(chars[idx].codePointAt(0)!);
      idx += 1;
    }
  }

  return { kind: 'charClass', negate, chars: charSet, ranges };
}

function matchesCharClass(
  step: Extract<GlobStep, { kind: 'charClass' }>,
  ch: string
): boolean {
  if (ch === '/') return false;
  const cp = ch.codePointAt(0)!;
  let hit = step.chars.has(cp);
  if (!hit) {
    for (const [start, end] of step.ranges) {
      if (cp >= start && cp <= end) {
        hit = true;
        break;
      }
    }
  }
  return step.negate ? !hit : hit;
}

function matchesAtom(step: AtomStep, ch: string): boolean {
  switch (step.kind) {
    case 'literal':
      return ch === step.ch;
    case 'anyNonSlash':
      return ch !== '/';
    case 'charClass':
      return matchesCharClass(step, ch);
  }
}

function pushStep(steps: GlobStep[], step: GlobStep): void {
  const prev = steps[steps.length - 1];
  if (prev?.kind === 'globstar') {
    if (
      step.kind === 'globstar' ||
      step.kind === 'star' ||
      step.kind === 'globstarSlash'
    ) {
      return;
    }
  } else if (prev?.kind === 'globstarSlash') {
    if (step.kind === 'globstarSlash') return;
    if (step.kind === 'globstar' || step.kind === 'star') {
      steps[steps.length - 1] = { kind: 'globstar' };
      return;
    }
  } else if (prev?.kind === 'star') {
    if (step.kind === 'star') return;
    if (step.kind === 'globstar') {
      steps[steps.length - 1] = step;
      return;
    }
  }
  steps.push(step);
}

/** Compiles a glob pattern into a reusable linear-time predicate. */
export function compileGlob(
  pattern: string,
  options: GlobOptions = {}
): (value: string) => boolean {
  const {
    questionMark = true,
    characterClasses = false,
    plusQuantifier = false,
    segmentBoundaryGlobstar = false,
    unanchoredPrefix = false,
    directoryOnlySuffix = false,
    matchSubtree = false,
  } = options;

  const steps: GlobStep[] = [];
  if (unanchoredPrefix) pushStep(steps, { kind: 'globstarSlash' });

  for (let i = 0; i < pattern.length;) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        const atSegmentStart = i === 0 || pattern[i - 1] === '/';
        const slashAfter = pattern[i + 2] === '/';
        if (slashAfter && (!segmentBoundaryGlobstar || atSegmentStart)) {
          pushStep(steps, { kind: 'globstarSlash' });
          i += 3;
        } else {
          pushStep(steps, { kind: 'globstar' });
          i += 2;
        }
      } else {
        pushStep(steps, { kind: 'star' });
        i += 1;
      }
    } else if (ch === '?' && questionMark) {
      pushStep(steps, { kind: 'anyNonSlash' });
      i += 1;
    } else if (ch === '+' && plusQuantifier) {
      const prev = steps[steps.length - 1];
      if (
        prev &&
        (prev.kind === 'literal' ||
          prev.kind === 'anyNonSlash' ||
          prev.kind === 'charClass')
      ) {
        steps[steps.length - 1] = { kind: 'plus', inner: prev };
      } else {
        pushStep(steps, { kind: 'literal', ch: '+' });
      }
      i += 1;
    } else if (ch === '[' && characterClasses) {
      const end = pattern.indexOf(']', i + 1);
      if (end < 0) {
        pushStep(steps, { kind: 'literal', ch: '[' });
        i += 1;
      } else {
        pushStep(steps, parseCharClass(pattern.slice(i + 1, end)));
        i = end + 1;
      }
    } else {
      pushStep(steps, { kind: 'literal', ch });
      i += 1;
    }
  }

  if (directoryOnlySuffix) {
    pushStep(steps, { kind: 'literal', ch: '/' });
    pushStep(steps, { kind: 'globstar' });
  }

  const accept = steps.length;
  const inNext = new Int32Array(accept + 1);
  const epsSeen = new Int32Array(accept + 1);
  let stamp = 0;

  const nextStamp = () => {
    stamp++;
    if (stamp > 0x7fffffff) {
      inNext.fill(0);
      epsSeen.fill(0);
      stamp = 1;
    }
  };

  const pushNext = (q: number, out: number[]) => {
    if (inNext[q] !== stamp) {
      inNext[q] = stamp;
      out.push(q);
    }
  };

  const addEpsilon = (start: number, out: number[]) => {
    for (let q = start; ; q++) {
      if (epsSeen[q] === stamp) break;
      epsSeen[q] = stamp;
      pushNext(q, out);
      if (q === accept) break;
      const kind = steps[q].kind;
      if (kind !== 'star' && kind !== 'globstar' && kind !== 'globstarSlash') {
        break;
      }
    }
  };

  return (value: string): boolean => {
    let curr: number[] = [];
    let next: number[] = [];
    nextStamp();
    addEpsilon(0, curr);

    for (const ch of value) {
      if (matchSubtree && ch === '/' && curr.includes(accept)) {
        return true;
      }
      if (curr.length === 0) return false;
      nextStamp();
      next.length = 0;
      for (let k = 0; k < curr.length; k++) {
        const q = curr[k];
        if (q === accept) continue;
        const step = steps[q];
        switch (step.kind) {
          case 'literal':
            if (ch === step.ch) addEpsilon(q + 1, next);
            break;
          case 'anyNonSlash':
            if (ch !== '/') addEpsilon(q + 1, next);
            break;
          case 'charClass':
            if (matchesCharClass(step, ch)) addEpsilon(q + 1, next);
            break;
          case 'plus':
            if (matchesAtom(step.inner, ch)) {
              addEpsilon(q, next);
              addEpsilon(q + 1, next);
            }
            break;
          case 'star':
            if (ch !== '/') addEpsilon(q, next);
            break;
          case 'globstar':
            addEpsilon(q, next);
            break;
          case 'globstarSlash':
            pushNext(q, next);
            if (ch === '/') addEpsilon(q + 1, next);
            break;
        }
      }
      const tmp = curr;
      curr = next;
      next = tmp;
    }

    return curr.includes(accept);
  };
}
