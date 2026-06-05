/**
 * Heuristic parser for table-driven subtests (similar constraints to GoLand:
 * slice assigned to a var, struct literals with a string `name:` field, t.Run(loopVar.name, ...)).
 */

function skipBalancedBlock(s, openBraceIdx) {
  if (s[openBraceIdx] !== '{') {
    return -1;
  }
  let depth = 0;
  for (let i = openBraceIdx; i < s.length; i++) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '/') {
      i++;
      while (i < s.length && s[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) {
        i++;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\' && q !== '`') {
          i += 2;
          continue;
        }
        if (s[i] === q) {
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < s.length) {
        if (s[i] === '\\') {
          i += 2;
          continue;
        }
        if (s[i] === "'") {
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

function getLineNumber(text, index) {
  let line = 0;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') {
      line++;
    }
  }
  return line;
}

function extractTestFunctions(text) {
  const results = [];
  const re = /func\s+(Test\w+)\s*\(\s*t\s*\*testing\.T\s*\)\s*\{/g;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1];
    const braceIdx = re.lastIndex - 1;
    const afterBody = skipBalancedBlock(text, braceIdx);
    if (afterBody < 0) {
      continue;
    }
    const body = text.slice(braceIdx + 1, afterBody - 1);
    const line = getLineNumber(text, m.index);
    results.push({ name, body, bodyStartIdx: braceIdx + 1, line });
  }
  return results;
}

function findTableSliceBinding(body) {
  const runRe = /t\.Run\(\s*(\w+)\.(?:[nN]ame)\s*,/g;
  let m;
  while ((m = runRe.exec(body))) {
    const loopVar = m[1];
    const runIdx = m.index;
    const head = body.slice(0, runIdx);
    const forRe = new RegExp(`for\\s+_,\\s*${loopVar}\\s*:=\\s*range\\s+(\\w+)`, 'g');
    let sliceVar = null;
    let fm;
    while ((fm = forRe.exec(head))) {
      sliceVar = fm[1];
    }
    if (sliceVar) {
      return { sliceVar, runIdx };
    }
  }
  return null;
}

function findSliceCompositeValueBlock(body, sliceVar) {
  const re = new RegExp(`\\b${sliceVar}\\s*:?=\\s*\\[\\]struct\\s*\\{`);
  const m = re.exec(body);
  if (!m) {
    return null;
  }
  const typeBraceOpen = m.index + m[0].length - 1;
  if (body[typeBraceOpen] !== '{') {
    return null;
  }
  const afterType = skipBalancedBlock(body, typeBraceOpen);
  if (afterType < 0) {
    return null;
  }
  let i = afterType;
  while (i < body.length && /\s/.test(body[i])) {
    i++;
  }
  if (body[i] !== '{') {
    return null;
  }
  const afterVals = skipBalancedBlock(body, i);
  if (afterVals < 0) {
    return null;
  }
  return {
    content: body.slice(i + 1, afterVals - 1),
    startIdx: i + 1
  };
}

function extractNameFromStructLiteral(lit) {
  const dbl = lit.match(/\bname:\s*"((?:[^"\\]|\\.)*)"/);
  if (dbl) {
    return dbl[1].replace(/\\"/g, '"');
  }
  const raw = lit.match(/\bname:\s*`([^`]*)`/);
  if (raw) {
    return raw[1];
  }
  return null;
}

function parseTopLevelStructLiterals(valuesBlock) {
  const literals = [];
  let i = 0;
  while (i < valuesBlock.length) {
    while (i < valuesBlock.length && /\s/.test(valuesBlock[i])) {
      i++;
    }
    if (valuesBlock[i] !== '{') {
      break;
    }
    const start = i;
    const end = skipBalancedBlock(valuesBlock, i);
    if (end < 0) {
      break;
    }
    literals.push({
      content: valuesBlock.slice(start, end - 1),
      startIdx: start
    });
    i = end;
    while (i < valuesBlock.length && /[,\s]/.test(valuesBlock[i])) {
      i++;
    }
  }
  return literals;
}

function tableSubtestNamesForFunc(body) {
  const binding = findTableSliceBinding(body);
  if (!binding) {
    return [];
  }
  const blockInfo = findSliceCompositeValueBlock(body, binding.sliceVar);
  if (!blockInfo) {
    return [];
  }
  const literals = parseTopLevelStructLiterals(blockInfo.content);
  const subtests = [];
  for (const lit of literals) {
    const n = extractNameFromStructLiteral(lit.content);
    if (n != null && n !== '') {
      subtests.push({
        name: n,
        relativeIdx: blockInfo.startIdx + lit.startIdx
      });
    }
  }
  return subtests;
}

/**
 * @param {string} source
 * @returns {{ tests: { name: string, line: number, subtests: { name: string, line: number }[] }[] }}
 */
function parseTestFile(source) {
  const funcs = extractTestFunctions(source);
  const tests = funcs.map(({ name, body, bodyStartIdx, line }) => {
    const subsInfo = tableSubtestNamesForFunc(body);
    const subtests = subsInfo.map((s) => {
      const absoluteIdx = bodyStartIdx + s.relativeIdx;
      const subLine = getLineNumber(source, absoluteIdx);
      return {
        name: s.name,
        line: subLine
      };
    });
    return { name, line, subtests };
  });
  return { tests };
}

function regexQuote(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} testName
 * @param {string} subName
 */
function subtestRunPattern(testName, subName) {
  return `^${regexQuote(testName)}/${regexQuote(subName)}$`;
}

module.exports = {
  parseTestFile,
  subtestRunPattern,
  regexQuote
};
