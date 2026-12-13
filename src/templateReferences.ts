/**
 * 查找模板 / 位置资源在 Python 代码里的引用（纯函数部分）。
 * 认三种写法：<别名>.<名字>（fL.btn）、self.pos.<路径>、以及字符串键 "名字"（feature key）。
 */
export interface TextReference {
  line: number;
  column: number;
  length: number;
  kind: 'feature' | 'position' | 'key';
  preview: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function findReferencesInText(text: string, name: string, aliases: string[]): TextReference[] {
  if (!name) return [];
  const n = escapeRe(name);
  const alias = aliases.length ? aliases.map(escapeRe).join('|') : 'fL';
  const patterns: [TextReference['kind'], RegExp][] = [
    ['feature', new RegExp(`(?<![\\p{ID_Continue}.])(?:${alias})[ \\t]*\\.[ \\t]*${n}(?![\\p{ID_Continue}])`, 'gu')],
    ['position', new RegExp(`(?<![\\p{ID_Continue}.])self[ \\t]*\\.[ \\t]*pos[ \\t]*\\.[ \\t]*${n}(?![\\p{ID_Continue}])`, 'gu')],
  ];
  const out: TextReference[] = [];
  const lines = text.split(/\r?\n/);
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1);
  let line = 0;
  const addKey = (offset: number, length: number) => {
    while (line + 1 < offsets.length && offsets[line + 1] <= offset) line++;
    out.push({ line, column: offset - offsets[line], length, kind: 'key', preview: lines[line].trimStart().slice(0, 160) });
  };
  // Mask comments and strings without changing positions. Exact ordinary string keys
  // remain candidates, while docstrings and text containing alias examples do not.
  const code = text.replace(/#[^\r\n]*|("""|''')(?:\\[\s\S]|(?!\1)[^\\])*?(?:\1|$)|(["'])(?:\\[\s\S]|(?!\2)[^\\\r\n])*(?:\2|$)/g,
    (token: string, triple: string | undefined, quote: string | undefined, offset: number) => {
      if (quote && token.endsWith(quote) && token.length >= 2) {
        const prefix = text.slice(Math.max(0, offset - 3), offset).match(/[a-zA-Z]+$/)?.[0] ?? '';
        const value = token.slice(1, -1).replace(/\\([\\'"])/g, '$1');
        if (!/[bf]/i.test(prefix) && value === name) addKey(offset, token.length);
      }
      return token.replace(/[^\r\n]/g, ' ');
    });
  code.split(/\r?\n/).forEach((lineText, line) => {
    const trimmed = lines[line].trimStart();
    for (const [kind, re] of patterns) {
      re.lastIndex = 0;
      for (let m = re.exec(lineText); m; m = re.exec(lineText)) {
        out.push({ line, column: m.index, length: m[0].length, kind, preview: trimmed.slice(0, 160) });
      }
    }
  });
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
